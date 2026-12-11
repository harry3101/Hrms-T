import { Router, type IRouter } from "express";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { db, attendanceTable, employeesTable } from "@workspace/db";
import { protect, authorize } from "../middlewares/auth.js";
import { attendanceDate, deskClosingTime, effectiveCheckout } from "../lib/attendance-time.js";
import {
  FACE_MATCH_THRESHOLD,
  FACE_MATCH_THRESHOLD_SQ,
  faceDistanceSq,
  isValidDescriptor,
  MIN_CHECKOUT_GAP_MINUTES,
  parseFaceDescriptor,
} from "../lib/face-match.js";

const router: IRouter = Router();

const AUTHORITY_ROLES = ["SUPER_ADMIN", "ADMIN", "HR", "MANAGER", "TEAM_LEADER"] as const;

type CachedFace = {
  id: number;
  employeeCode: string;
  firstName: string;
  lastName: string;
  role: string;
  email: string;
  faceEnrolledAt: Date | null;
  descriptor: number[];
};

let enrolledCache: { at: number; rows: CachedFace[] } | null = null;
const ENROLLED_CACHE_MS = 15_000;

function invalidateEnrolledCache() {
  enrolledCache = null;
}

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function fmtToday(record: typeof attendanceTable.$inferSelect | null) {
  if (!record) return null;
  return {
    id: record.id,
    date: record.date,
    status: record.status,
    checkInTime: toIso(record.checkInTime),
    checkOutTime: toIso(record.checkOutTime),
    workingHours: record.workingHours,
    eodSubmitted: record.eodSubmitted,
  };
}

async function getTodayRecord(employeeId: number) {
  const today = attendanceDate();
  const rows = await db
    .select()
    .from(attendanceTable)
    .where(and(eq(attendanceTable.employeeId, employeeId), eq(attendanceTable.date, today)))
    .limit(1);
  return rows[0] ?? null;
}

async function loadEnrolledEmployees(): Promise<CachedFace[]> {
  const now = Date.now();
  if (enrolledCache && now - enrolledCache.at < ENROLLED_CACHE_MS) {
    return enrolledCache.rows;
  }

  const rows = await db
    .select({
      id: employeesTable.id,
      employeeCode: employeesTable.employeeId,
      firstName: employeesTable.firstName,
      lastName: employeesTable.lastName,
      role: employeesTable.role,
      email: employeesTable.email,
      faceDescriptor: employeesTable.faceDescriptor,
      faceEnrolledAt: employeesTable.faceEnrolledAt,
    })
    .from(employeesTable)
    .where(and(eq(employeesTable.status, "active"), isNotNull(employeesTable.faceDescriptor)))
    .orderBy(asc(employeesTable.firstName), asc(employeesTable.lastName));

  const parsed: CachedFace[] = [];
  for (const row of rows) {
    const descriptor = parseFaceDescriptor(row.faceDescriptor);
    if (!descriptor) continue;
    parsed.push({
      id: row.id,
      employeeCode: row.employeeCode,
      firstName: row.firstName,
      lastName: row.lastName,
      role: row.role,
      email: row.email,
      faceEnrolledAt: row.faceEnrolledAt,
      descriptor,
    });
  }

  enrolledCache = { at: now, rows: parsed };
  return parsed;
}

function matchFace(
  descriptor: number[],
  enrolled: CachedFace[],
): { employee: CachedFace; distance: number } | null {
  let best: { employee: CachedFace; distanceSq: number } | null = null;
  for (const emp of enrolled) {
    const distanceSq = faceDistanceSq(emp.descriptor, descriptor);
    if (distanceSq > FACE_MATCH_THRESHOLD_SQ) continue;
    if (!best || distanceSq < best.distanceSq) best = { employee: emp, distanceSq };
  }
  if (!best) return null;
  return { employee: best.employee, distance: Math.sqrt(best.distanceSq) };
}

function resolvePhase(enrolled: boolean, record: typeof attendanceTable.$inferSelect | null) {
  if (!enrolled) return "enroll" as const;
  if (!record?.checkInTime) return "check_in" as const;
  if (!record.checkOutTime && !record.eodSubmitted) return "check_out" as const;
  return "done" as const;
}

async function punchForEmployee(
  employee: { id: number; role: string },
  selfieUrl: string,
  lat: number | null,
  lng: number | null,
  distance: number,
) {
  const now = new Date();
  const today = attendanceDate(now);
  const existing = await getTodayRecord(employee.id);
  const phase = resolvePhase(true, existing);

  if (phase === "done") {
    return {
      statusCode: 200 as const,
      body: {
        message: "Attendance already completed for today.",
        action: "done" as const,
        attendance: fmtToday(existing),
      },
    };
  }

  if (phase === "check_in") {
    if (employee.role === "Desk Employee" && now >= deskClosingTime(today)) {
      return {
        statusCode: 400 as const,
        body: {
          error: "Desk Employee attendance closes at 6:30 PM IST. Check-in is no longer available today.",
        },
      };
    }

    const indiaTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(now);
    const [hour, minute] = indiaTime.split(":").map(Number);
    const totalMins = hour! * 60 + minute!;

    let status = "Present";
    if (totalMins >= 14 * 60) status = "Half Day";
    else if (totalMins >= 11 * 60) status = "Late";

    const checkInData = {
      status,
      checkInTime: now,
      checkInLat: lat,
      checkInLng: lng,
      checkInSelfie: selfieUrl,
      remarks: `Face attendance in (match ${Math.round(distance * 1000) / 1000})`,
    };

    const [record] = await db
      .insert(attendanceTable)
      .values({ employeeId: employee.id, date: today, ...checkInData })
      .onConflictDoUpdate({
        target: [attendanceTable.employeeId, attendanceTable.date],
        set: checkInData,
        setWhere: sql`${attendanceTable.checkInTime} IS NULL AND ${attendanceTable.checkOutTime} IS NULL
          AND COALESCE(${attendanceTable.eodSubmitted}, false) = false AND ${attendanceTable.status} <> 'On Leave'`,
      })
      .returning();

    if (!record) {
      return {
        statusCode: 409 as const,
        body: { error: "Already checked in or on approved leave today." },
      };
    }

    return {
      statusCode: 201 as const,
      body: {
        message: "Face recognized — attendance marked IN.",
        action: "check_in" as const,
        matchDistance: Math.round(distance * 1000) / 1000,
        attendance: fmtToday(record),
      },
    };
  }

  if (!existing?.checkInTime) {
    return {
      statusCode: 409 as const,
      body: { error: "Please check in before checking out." },
    };
  }

  const minsSinceIn = (now.getTime() - existing.checkInTime.getTime()) / 60000;
  if (minsSinceIn < MIN_CHECKOUT_GAP_MINUTES) {
    return {
      statusCode: 200 as const,
      body: {
        message: `Already checked in. Come back later to check out (min ${MIN_CHECKOUT_GAP_MINUTES} min gap).`,
        action: "waiting_checkout" as const,
        attendance: fmtToday(existing),
      },
    };
  }

  const checkOut = effectiveCheckout(employee.role, existing.date, now);
  const workingHours = (checkOut.getTime() - existing.checkInTime.getTime()) / (1000 * 60 * 60);

  const [record] = await db
    .update(attendanceTable)
    .set({
      checkOutTime: checkOut,
      workingHours: Math.max(0, Math.round(workingHours * 100) / 100),
      eodSubmitted: true,
      eodVisits: existing.eodVisits ?? 0,
      eodKm: existing.eodKm ?? 0,
      eodLeads: existing.eodLeads ?? 0,
      eodOrders: existing.eodOrders ?? 0,
      eodCollection: existing.eodCollection ?? 0,
      eodRemarks: `Face attendance out (match ${Math.round(distance * 1000) / 1000})`,
      checkOutLat: lat ?? undefined,
      checkOutLng: lng ?? undefined,
    })
    .where(
      and(
        eq(attendanceTable.id, existing.id),
        sql`COALESCE(${attendanceTable.eodSubmitted}, false) = false`,
      ),
    )
    .returning();

  if (!record) {
    return {
      statusCode: 409 as const,
      body: { error: "Already checked out for today." },
    };
  }

  return {
    statusCode: 200 as const,
    body: {
      message: "Face recognized — attendance marked OUT.",
      action: "check_out" as const,
      matchDistance: Math.round(distance * 1000) / 1000,
      attendance: fmtToday(record),
    },
  };
}

// ── GET /attendance/face/enrolled — registered faces (admin panel) ────────────
router.get(
  "/attendance/face/enrolled",
  protect,
  authorize(...AUTHORITY_ROLES),
  async (_req, res): Promise<void> => {
    const enrolled = await loadEnrolledEmployees();
    const today = attendanceDate();
    const todayRows = await db
      .select()
      .from(attendanceTable)
      .where(eq(attendanceTable.date, today));
    const byEmp = new Map(todayRows.map((r) => [r.employeeId, r]));

    res.json({
      employees: enrolled.map((e) => ({
        id: e.id,
        employeeCode: e.employeeCode,
        name: `${e.firstName} ${e.lastName}`.trim(),
        role: e.role,
        email: e.email,
        enrolledAt: toIso(e.faceEnrolledAt),
        today: fmtToday(byEmp.get(e.id) ?? null),
      })),
    });
  },
);

// ── GET /attendance/face/employees — all employees for register dropdown ──────
router.get(
  "/attendance/face/employees",
  protect,
  authorize(...AUTHORITY_ROLES),
  async (_req, res): Promise<void> => {
    const rows = await db
      .select({
        id: employeesTable.id,
        employeeCode: employeesTable.employeeId,
        firstName: employeesTable.firstName,
        lastName: employeesTable.lastName,
        role: employeesTable.role,
        email: employeesTable.email,
        faceEnrolledAt: employeesTable.faceEnrolledAt,
        faceDescriptor: employeesTable.faceDescriptor,
      })
      .from(employeesTable)
      .where(eq(employeesTable.status, "active"))
      .orderBy(asc(employeesTable.firstName), asc(employeesTable.lastName));

    res.json({
      employees: rows.map((e) => ({
        id: e.id,
        employeeId: e.employeeCode,
        firstName: e.firstName,
        lastName: e.lastName,
        role: e.role,
        email: e.email,
        enrolled: Boolean(parseFaceDescriptor(e.faceDescriptor)),
        enrolledAt: toIso(e.faceEnrolledAt),
      })),
    });
  },
);

// ── POST /attendance/face/enroll — admin assigns face to selected employee ────
router.post(
  "/attendance/face/enroll",
  protect,
  authorize(...AUTHORITY_ROLES),
  async (req, res): Promise<void> => {
    const { descriptor, employeeId } = req.body ?? {};
    const targetId = Number(employeeId);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: "Select an employee to register this face." });
      return;
    }
    if (!isValidDescriptor(descriptor)) {
      res.status(400).json({ error: "A valid face descriptor is required." });
      return;
    }

    const [employee] = await db
      .select({ id: employeesTable.id, firstName: employeesTable.firstName, lastName: employeesTable.lastName })
      .from(employeesTable)
      .where(eq(employeesTable.id, targetId))
      .limit(1);

    if (!employee) {
      res.status(404).json({ error: "Employee not found." });
      return;
    }

    const enrolledAt = new Date();
    await db
      .update(employeesTable)
      .set({
        faceDescriptor: JSON.stringify(descriptor),
        faceEnrolledAt: enrolledAt,
      })
      .where(eq(employeesTable.id, targetId));

    invalidateEnrolledCache();

    res.status(201).json({
      message: `Face registered for ${employee.firstName} ${employee.lastName}.`.trim(),
      enrolled: true,
      employeeId: employee.id,
      employeeName: `${employee.firstName} ${employee.lastName}`.trim(),
      enrolledAt: toIso(enrolledAt),
    });
  },
);

// ── DELETE /attendance/face/enroll/:employeeId ────────────────────────────────
router.delete(
  "/attendance/face/enroll/:employeeId",
  protect,
  authorize(...AUTHORITY_ROLES),
  async (req, res): Promise<void> => {
    const targetId = Number(req.params.employeeId);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: "Invalid employee id." });
      return;
    }

    await db
      .update(employeesTable)
      .set({ faceDescriptor: null, faceEnrolledAt: null })
      .where(eq(employeesTable.id, targetId));

    invalidateEnrolledCache();

    res.json({ message: "Face enrollment cleared.", enrolled: false, employeeId: targetId });
  },
);

// ── POST /attendance/face/identify — match face + return live attendance card ─
router.post("/attendance/face/identify", protect, async (req, res): Promise<void> => {
  const { descriptor, punch, selfieUrl, lat, lng } = req.body ?? {};
  if (!isValidDescriptor(descriptor)) {
    res.status(400).json({ error: "A valid face descriptor is required." });
    return;
  }

  const enrolled = await loadEnrolledEmployees();
  if (enrolled.length === 0) {
    // 200 — never 401; authFetch treats 401 as session expiry and logs the user out.
    res.status(200).json({
      matched: false,
      error: "No faces registered yet. Ask Admin/HR to register employees first.",
    });
    return;
  }

  const match = matchFace(descriptor, enrolled);
  if (!match) {
    // 200 — never 401; unknown face is a business result, not an auth failure.
    res.status(200).json({
      matched: false,
      error: "This user is not in our system.",
      threshold: FACE_MATCH_THRESHOLD,
    });
    return;
  }

  const { employee, distance } = match;
  let attendance = fmtToday(await getTodayRecord(employee.id));
  let punchResult: { action?: string; message?: string } | null = null;

  const shouldPunch = punch === true || punch === "true";
  if (shouldPunch) {
    if (typeof selfieUrl !== "string" || !selfieUrl.trim()) {
      res.status(400).json({ error: "Selfie capture is required to mark attendance." });
      return;
    }
    const result = await punchForEmployee(
      employee,
      selfieUrl,
      typeof lat === "number" ? lat : null,
      typeof lng === "number" ? lng : null,
      distance,
    );
    if (result.statusCode >= 400 && "error" in result.body) {
      res.status(result.statusCode).json({
        matched: true,
        employee: {
          id: employee.id,
          employeeCode: employee.employeeCode,
          name: `${employee.firstName} ${employee.lastName}`.trim(),
          role: employee.role,
        },
        matchDistance: Math.round(distance * 1000) / 1000,
        today: attendance,
        ...result.body,
      });
      return;
    }
    attendance = result.body.attendance ?? attendance;
    punchResult = {
      action: result.body.action,
      message: result.body.message,
    };
  }

  const phase = !attendance?.checkInTime
    ? "check_in"
    : !attendance.checkOutTime && !attendance.eodSubmitted
      ? "check_out"
      : "done";

  res.json({
    matched: true,
    employee: {
      id: employee.id,
      employeeCode: employee.employeeCode,
      name: `${employee.firstName} ${employee.lastName}`.trim(),
      role: employee.role,
      email: employee.email,
    },
    matchDistance: Math.round(distance * 1000) / 1000,
    today: attendance,
    phase,
    punch: punchResult,
  });
});

export default router;
