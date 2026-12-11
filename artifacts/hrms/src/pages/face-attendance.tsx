import { useCallback, useEffect, useRef, useState } from "react";
import { format } from "date-fns";
import {
  Camera,
  CheckCircle2,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  ScanFace,
  ShieldAlert,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useAuth, authFetch } from "@/lib/auth-context";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SearchableEmployeeSelect } from "@/components/ui/searchable-employee-select";
import { useToast } from "@/hooks/use-toast";
import {
  averageDescriptors,
  captureJpeg,
  detectFaceDescriptor,
  getCurrentPosition,
  loadFaceApi,
} from "@/lib/face-api";

type AuthorityRole = "SUPER_ADMIN" | "ADMIN" | "HR" | "MANAGER" | "TEAM_LEADER";

interface DirectoryEmployee {
  id: number;
  employeeId: string;
  firstName: string;
  lastName: string;
  role: string;
  email: string;
  enrolled: boolean;
  enrolledAt: string | null;
}

interface EnrolledEmployee {
  id: number;
  employeeCode: string;
  name: string;
  role: string;
  email: string;
  enrolledAt: string | null;
  today: AttendanceToday | null;
}

interface AttendanceToday {
  id: number;
  date: string;
  status: string;
  checkInTime: string | null;
  checkOutTime: string | null;
  workingHours: number | null;
  eodSubmitted: boolean;
}

interface LiveMatch {
  employee: {
    id: number;
    employeeCode: string;
    name: string;
    role: string;
    email?: string;
  };
  matchDistance: number;
  today: AttendanceToday | null;
  phase: string;
  punch?: { action?: string; message?: string } | null;
}

const AUTHORITY_ROLES: AuthorityRole[] = [
  "SUPER_ADMIN",
  "ADMIN",
  "HR",
  "MANAGER",
  "TEAM_LEADER",
];

function formatTime(value: string | null | undefined) {
  if (!value) return "—";
  return format(new Date(value), "hh:mm a");
}

export default function FaceAttendance() {
  const { user } = useAuth();
  const { toast } = useToast();
  const isAuthority = AUTHORITY_ROLES.includes((user?.role || "") as AuthorityRole);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanningRef = useRef(false);
  const inFlightRef = useRef(false);
  /** Last matched face descriptor — used when user taps Check In / Check Out */
  const lastDescriptorRef = useRef<number[] | null>(null);

  const regVideoRef = useRef<HTMLVideoElement>(null);
  const regCanvasRef = useRef<HTMLCanvasElement>(null);
  const regStreamRef = useRef<MediaStream | null>(null);
  const regScanningRef = useRef(false);
  const regSamplesRef = useRef<Float32Array[]>([]);

  const [modelsReady, setModelsReady] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [hint, setHint] = useState("Camera is off — click Open camera to start");
  const [liveMatch, setLiveMatch] = useState<LiveMatch | null>(null);
  const [unknownUser, setUnknownUser] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  const [punching, setPunching] = useState(false);
  const punchingRef = useRef(false);

  const [enrolled, setEnrolled] = useState<EnrolledEmployee[]>([]);
  const [directory, setDirectory] = useState<DirectoryEmployee[]>([]);
  const [loadingLists, setLoadingLists] = useState(false);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerMode, setRegisterMode] = useState<"register" | "reregister">("register");
  const [selectedEmployeeId, setSelectedEmployeeId] = useState("");
  const [regHint, setRegHint] = useState("Open camera to capture face");
  const [regCameraOn, setRegCameraOn] = useState(false);
  const [regCount, setRegCount] = useState(0);
  const [regDescriptor, setRegDescriptor] = useState<number[] | null>(null);
  const [regBusy, setRegBusy] = useState(false);
  const [regCameraError, setRegCameraError] = useState<string | null>(null);

  const stopMainCamera = useCallback(() => {
    scanningRef.current = false;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOpen(false);
  }, []);

  const stopRegCamera = useCallback(() => {
    regScanningRef.current = false;
    regStreamRef.current?.getTracks().forEach((t) => t.stop());
    regStreamRef.current = null;
    if (regVideoRef.current) regVideoRef.current.srcObject = null;
    setRegCameraOn(false);
  }, []);

  const initModels = useCallback(async () => {
    setModelsError(null);
    setModelsReady(false);
    try {
      await loadFaceApi();
      setModelsReady(true);
    } catch (err) {
      setModelsError(err instanceof Error ? err.message : "Model load failed");
    }
  }, []);

  const refreshLists = useCallback(async () => {
    if (!isAuthority) return;
    setLoadingLists(true);
    try {
      const [enrolledRes, employeesRes] = await Promise.all([
        authFetch("/api/attendance/face/enrolled"),
        authFetch("/api/attendance/face/employees"),
      ]);
      const enrolledData = await enrolledRes.json();
      const employeesData = await employeesRes.json();
      if (!enrolledRes.ok) throw new Error(enrolledData.error || "Failed to load enrolled faces");
      if (!employeesRes.ok) throw new Error(employeesData.error || "Failed to load employees");
      setEnrolled(enrolledData.employees || []);
      setDirectory(employeesData.employees || []);
    } catch (err) {
      toast({
        title: "Unable to load face directory",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setLoadingLists(false);
    }
  }, [isAuthority, toast]);

  useEffect(() => {
    void initModels();
    void refreshLists();
    return () => {
      stopMainCamera();
      stopRegCamera();
    };
  }, [initModels, refreshLists, stopMainCamera, stopRegCamera]);

  const startMainCamera = async () => {
    setCameraError(null);
    setHint("Looking for a registered face…");
    setLiveMatch(null);
    setUnknownUser(false);
    try {
      // Stop any previous stream first
      streamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user" },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOpen(true);
    } catch (err) {
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Camera permission denied. Allow camera access in the browser and retry."
          : "Camera permission denied or unavailable.";
      setCameraError(message);
      setCameraOpen(false);
    }
  };

  // Attach stream after <video> mounts (cameraOpen becomes true)
  useEffect(() => {
    if (!cameraOpen) return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return;
    video.srcObject = stream;
    void video.play().catch(() => {
      setCameraError("Could not start camera preview. Click Open camera again.");
    });
  }, [cameraOpen]);

  // Live identify only — check-in / check-out happen when user taps the button
  useEffect(() => {
    if (!cameraOpen || !modelsReady) return;
    let cancelled = false;
    scanningRef.current = true;
    inFlightRef.current = false;
    lastDescriptorRef.current = null;
    setUnknownUser(false);

    const LOOP_MS = 600;

    const tick = async () => {
      if (cancelled || !scanningRef.current) return;
      const video = videoRef.current;
      if (!video || video.readyState < 2) {
        setTimeout(() => void tick(), LOOP_MS);
        return;
      }
      if (inFlightRef.current || punchingRef.current) {
        setTimeout(() => void tick(), LOOP_MS);
        return;
      }

      try {
        const descriptor = await detectFaceDescriptor(video);
        if (!scanningRef.current || cancelled) return;

        if (!descriptor) {
          setHint("No face detected — stand in front of the camera");
          setTimeout(() => void tick(), LOOP_MS);
          return;
        }

        inFlightRef.current = true;
        setIdentifying(true);

        const identifyRes = await authFetch("/api/attendance/face/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            descriptor: Array.from(descriptor),
            punch: false,
          }),
        });
        const identifyData = await identifyRes.json();
        if (!scanningRef.current || cancelled) return;

        if (!identifyData.matched || !identifyData.employee?.id) {
          lastDescriptorRef.current = null;
          setUnknownUser(true);
          setLiveMatch(null);
          setHint(identifyData.error || "This user is not in our system");
          return;
        }

        lastDescriptorRef.current = Array.from(descriptor);
        setUnknownUser(false);
        setLiveMatch(identifyData as LiveMatch);

        const inTime = identifyData.today?.checkInTime
          ? formatTime(identifyData.today.checkInTime)
          : null;
        const outTime = identifyData.today?.checkOutTime
          ? formatTime(identifyData.today.checkOutTime)
          : null;
        if (outTime) {
          setHint(`${identifyData.employee.name} · day complete (Out ${outTime})`);
        } else if (inTime) {
          setHint(`${identifyData.employee.name} · checked in ${inTime} — tap Check Out when leaving`);
        } else {
          setHint(`${identifyData.employee.name} recognized — tap Check In`);
        }
      } catch (err) {
        setHint(err instanceof Error ? err.message : "Recognition failed");
      } finally {
        inFlightRef.current = false;
        setIdentifying(false);
        if (!cancelled && scanningRef.current) {
          setTimeout(() => void tick(), LOOP_MS);
        }
      }
    };

    const timer = setTimeout(() => void tick(), 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      scanningRef.current = false;
      inFlightRef.current = false;
    };
  }, [cameraOpen, modelsReady]);

  const punchAttendance = async (action: "check_in" | "check_out") => {
    if (punchingRef.current) return;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !cameraOpen) {
      toast({
        title: "Camera required",
        description: "Open the camera and keep your face in view, then try again.",
        variant: "destructive",
      });
      return;
    }

    punchingRef.current = true;
    setPunching(true);
    try {
      let descriptor = lastDescriptorRef.current;
      if (!descriptor) {
        const fresh = await detectFaceDescriptor(video);
        if (fresh) descriptor = Array.from(fresh);
      }
      if (!descriptor) {
        throw new Error("Face not detected. Look at the camera and try again.");
      }

      const coords = await getCurrentPosition();
      const selfieUrl = captureJpeg(video, canvas);
      const punchRes = await authFetch("/api/attendance/face/identify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          descriptor,
          punch: true,
          selfieUrl,
          lat: coords?.lat,
          lng: coords?.lng,
        }),
      });
      const punchData = await punchRes.json();

      if (!punchRes.ok || !punchData.matched) {
        throw new Error(
          punchData.error || punchData.message || "Could not mark attendance for this face.",
        );
      }

      setUnknownUser(false);
      setLiveMatch(punchData as LiveMatch);
      lastDescriptorRef.current = descriptor;

      const punched = punchData.punch?.action as string | undefined;
      if (punched === "check_in") {
        toast({ title: "Checked in", description: punchData.punch?.message || "Attendance marked IN" });
        setHint(`${punchData.employee.name} · checked in — tap Check Out when leaving`);
      } else if (punched === "check_out") {
        toast({ title: "Checked out", description: punchData.punch?.message || "Attendance marked OUT" });
        setHint(`${punchData.employee.name} · checked out`);
      } else if (punched === "done") {
        toast({ title: "Already completed", description: punchData.punch?.message || "Day already complete" });
      } else if (punched === "waiting_checkout") {
        toast({ title: "Already checked in", description: punchData.punch?.message || "Wait before check-out" });
      } else if (action === "check_in" && punchData.today?.checkInTime) {
        toast({ title: "Checked in", description: "Attendance marked IN" });
      } else if (action === "check_out" && punchData.today?.checkOutTime) {
        toast({ title: "Checked out", description: "Attendance marked OUT" });
      }

      void refreshLists();
    } catch (err) {
      toast({
        title: action === "check_in" ? "Check-in failed" : "Check-out failed",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      punchingRef.current = false;
      setPunching(false);
    }
  };

  const openRegisterDialog = (mode: "register" | "reregister") => {
    setRegisterMode(mode);
    setSelectedEmployeeId("");
    setRegDescriptor(null);
    setRegCount(0);
    regSamplesRef.current = [];
    setRegHint("Open camera, then capture the employee face");
    setRegCameraError(null);
    setRegisterOpen(true);
  };

  const closeRegisterDialog = () => {
    stopRegCamera();
    setRegisterOpen(false);
    setRegDescriptor(null);
    setRegCount(0);
    regSamplesRef.current = [];
  };

  const startRegCamera = async () => {
    setRegCameraError(null);
    setRegDescriptor(null);
    setRegCount(0);
    regSamplesRef.current = [];
    try {
      regStreamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user" },
        audio: false,
      });
      regStreamRef.current = stream;
      setRegCameraOn(true);
      setRegHint("Center the face — capturing samples…");
    } catch (err) {
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Camera permission denied. Allow camera access and retry."
          : "Camera permission denied or unavailable.";
      setRegCameraError(message);
      setRegCameraOn(false);
    }
  };

  useEffect(() => {
    if (!regCameraOn) return;
    const video = regVideoRef.current;
    const stream = regStreamRef.current;
    if (!video || !stream) return;
    video.srcObject = stream;
    void video.play().catch(() => {
      setRegCameraError("Could not start camera preview. Try Open camera again.");
    });
  }, [regCameraOn]);

  // Registration capture loop (3 samples)
  useEffect(() => {
    if (!registerOpen || !regCameraOn || !modelsReady || regDescriptor) return;
    let cancelled = false;
    regScanningRef.current = true;
    regSamplesRef.current = [];
    setRegCount(0);

    const tick = async () => {
      if (cancelled || !regScanningRef.current) return;
      const video = regVideoRef.current;
      if (!video || video.readyState < 2) {
        setTimeout(() => void tick(), 400);
        return;
      }
      try {
        const descriptor = await detectFaceDescriptor(video);
        if (!regScanningRef.current || cancelled) return;
        if (!descriptor) {
          setRegHint("No face detected — move closer");
          setTimeout(() => void tick(), 500);
          return;
        }
        regSamplesRef.current.push(descriptor);
        const count = regSamplesRef.current.length;
        setRegCount(count);
        setRegHint(`Face captured ${count}/3`);
        if (count < 3) {
          setTimeout(() => void tick(), 650);
          return;
        }
        regScanningRef.current = false;
        const avg = averageDescriptors(regSamplesRef.current);
        setRegDescriptor(avg);
        setRegHint("Face ready — select employee name and save");
        stopRegCamera();
      } catch (err) {
        setRegHint(err instanceof Error ? err.message : "Capture failed");
        setTimeout(() => void tick(), 1000);
      }
    };

    const timer = setTimeout(() => void tick(), 500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      regScanningRef.current = false;
    };
  }, [registerOpen, regCameraOn, modelsReady, regDescriptor, stopRegCamera]);

  const saveRegistration = async () => {
    if (!regDescriptor || !selectedEmployeeId) {
      toast({
        title: "Missing details",
        description: "Capture a face and select an employee name.",
        variant: "destructive",
      });
      return;
    }
    setRegBusy(true);
    try {
      const res = await authFetch("/api/attendance/face/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          employeeId: Number(selectedEmployeeId),
          descriptor: regDescriptor,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Registration failed");
      toast({
        title: registerMode === "reregister" ? "Face re-registered" : "Face registered",
        description: data.message,
      });
      closeRegisterDialog();
      await refreshLists();
    } catch (err) {
      toast({
        title: "Registration failed",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setRegBusy(false);
    }
  };

  const clearEnrollment = async (employeeId: number, name: string) => {
    const res = await authFetch(`/api/attendance/face/enroll/${employeeId}`, { method: "DELETE" });
    const data = await res.json();
    if (!res.ok) {
      toast({ title: "Clear failed", description: data.error || "Could not clear face", variant: "destructive" });
      return;
    }
    toast({ title: "Cleared", description: `Face data removed for ${name}` });
    await refreshLists();
  };

  const selectableEmployees =
    registerMode === "reregister"
      ? directory.filter((e) => e.enrolled)
      : directory;

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <ScanFace className="h-7 w-7 text-sky-700" />
            Face Attendance
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Open the camera to recognize employees. Authorities can register faces to employee records.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => void refreshLists()} disabled={loadingLists}>
            <RefreshCw className={`h-4 w-4 mr-1 ${loadingLists ? "animate-spin" : ""}`} />
            Refresh
          </Button>
          {isAuthority && (
            <>
              <Button size="sm" onClick={() => openRegisterDialog("register")} disabled={!modelsReady}>
                <UserPlus className="h-4 w-4 mr-1" />
                Register face
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => openRegisterDialog("reregister")}
                disabled={!modelsReady || enrolled.length === 0}
              >
                Re-register
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1.2fr_0.8fr]">
        <Card className="overflow-hidden">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Camera className="h-4 w-4" />
              Live camera
            </CardTitle>
            <CardDescription>
              {!modelsReady && !modelsError && "Loading face recognition models…"}
              {modelsError && `Model error: ${modelsError}`}
              {modelsReady && hint}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="relative aspect-[4/3] rounded-xl overflow-hidden bg-slate-950 border">
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                className={`absolute inset-0 h-full w-full object-cover scale-x-[-1] ${cameraOpen ? "opacity-100" : "opacity-0 pointer-events-none"}`}
              />
              {!cameraOpen && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-white gap-3 p-6 text-center">
                  <ScanFace className="h-12 w-12 text-sky-300" />
                  <p className="text-sm text-slate-300">Camera stays off until you open it.</p>
                  <Button onClick={() => void startMainCamera()}>
                    Open camera
                  </Button>
                </div>
              )}
              {cameraOpen && (
                <div className="pointer-events-none absolute inset-10 rounded-full border-2 border-sky-400/70 shadow-[0_0_0_9999px_rgba(2,6,23,0.28)]" />
              )}
              {identifying && (
                <div className="absolute top-3 right-3 rounded-full bg-black/50 px-3 py-1 text-xs text-white flex items-center gap-1">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Matching
                </div>
              )}
            </div>
            <canvas ref={canvasRef} className="hidden" />
            {cameraError && <p className="text-sm text-destructive mt-3">{cameraError}</p>}
            <div className="flex gap-2 mt-3">
              {modelsError && <Button onClick={() => void initModels()}>Retry model load</Button>}
              {cameraError && <Button onClick={() => void startMainCamera()}>Retry camera</Button>}
              {cameraOpen && (
                <Button
                  variant="outline"
                  onClick={() => {
                    stopMainCamera();
                    lastDescriptorRef.current = null;
                    setHint("Camera is off — click Open camera to start");
                    setLiveMatch(null);
                    setUnknownUser(false);
                  }}
                >
                  Close camera
                </Button>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Recognized employee</CardTitle>
            <CardDescription>Details update when a different face is recognized.</CardDescription>
          </CardHeader>
          <CardContent>
            {unknownUser ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 text-center space-y-2">
                <ShieldAlert className="h-10 w-10 text-amber-600 mx-auto" />
                <p className="font-semibold text-amber-900">This user is not in our system</p>
                <p className="text-sm text-amber-800">
                  Face not found in registered employees. Ask Admin/HR to register this face first.
                </p>
              </div>
            ) : !liveMatch ? (
              <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
                No face matched yet. Open the camera and face the lens.
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <p className="text-xl font-semibold">{liveMatch.employee.name}</p>
                  <p className="text-sm text-muted-foreground">
                    {liveMatch.employee.employeeCode} · {liveMatch.employee.role}
                  </p>
                  <div className="flex flex-wrap gap-2 mt-2">
                    <Badge variant="outline">Match {liveMatch.matchDistance.toFixed(3)}</Badge>
                    {!liveMatch.today?.checkInTime && (
                      <Badge className="bg-sky-600">Ready to check in</Badge>
                    )}
                    {liveMatch.today?.checkInTime && !liveMatch.today?.checkOutTime && (
                      <Badge className="bg-amber-600">Checked in — ready to check out</Badge>
                    )}
                    {liveMatch.today?.checkOutTime && (
                      <Badge className="bg-emerald-600">Day complete</Badge>
                    )}
                  </div>
                </div>

                {!liveMatch.today?.checkInTime && (
                  <Button
                    className="w-full"
                    disabled={punching || !cameraOpen}
                    onClick={() => void punchAttendance("check_in")}
                  >
                    {punching ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <LogIn className="h-4 w-4" />
                    )}
                    Check In
                  </Button>
                )}
                {liveMatch.today?.checkInTime && !liveMatch.today?.checkOutTime && (
                  <Button
                    className="w-full bg-amber-600 hover:bg-amber-700"
                    disabled={punching || !cameraOpen}
                    onClick={() => void punchAttendance("check_out")}
                  >
                    {punching ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <LogOut className="h-4 w-4" />
                    )}
                    Check Out
                  </Button>
                )}

                <div className="grid gap-3 text-sm">
                  <div className="flex items-center justify-between rounded-md bg-muted/50 px-3 py-2">
                    <span className="text-muted-foreground flex items-center gap-1">
                      <LogIn className="h-3.5 w-3.5" /> Check-in time
                    </span>
                    <span className="font-medium text-base">
                      {formatTime(liveMatch.today?.checkInTime)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-md bg-muted/50 px-3 py-2">
                    <span className="text-muted-foreground flex items-center gap-1">
                      <LogOut className="h-3.5 w-3.5" /> Check-out time
                    </span>
                    <span className="font-medium text-base">
                      {formatTime(liveMatch.today?.checkOutTime)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-md bg-muted/50 px-3 py-2">
                    <span className="text-muted-foreground">Working hours</span>
                    <span className="font-medium text-base">
                      {liveMatch.today?.workingHours != null
                        ? `${liveMatch.today.workingHours.toFixed(2)} h`
                        : "—"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-md bg-muted/50 px-3 py-2">
                    <span className="text-muted-foreground">Status</span>
                    <Badge variant="secondary">{liveMatch.today?.status || "Not marked"}</Badge>
                  </div>
                  {liveMatch.punch?.message && (
                    <p className="text-xs rounded-md bg-emerald-50 text-emerald-800 border border-emerald-100 px-3 py-2 flex items-start gap-2">
                      <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
                      {liveMatch.punch.message}
                    </p>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {isAuthority && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Users className="h-4 w-4" />
              Registered faces
            </CardTitle>
            <CardDescription>Employees with a saved face profile (admin / authority view).</CardDescription>
          </CardHeader>
          <CardContent>
            {enrolled.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No faces registered yet. Use <strong>Register face</strong> to add one.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-left">
                    <tr>
                      <th className="px-3 py-2 font-medium">Employee</th>
                      <th className="px-3 py-2 font-medium">Code</th>
                      <th className="px-3 py-2 font-medium">Role</th>
                      <th className="px-3 py-2 font-medium">Today in</th>
                      <th className="px-3 py-2 font-medium">Today out</th>
                      <th className="px-3 py-2 font-medium">Registered</th>
                      <th className="px-3 py-2 font-medium"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {enrolled.map((row) => (
                      <tr key={row.id} className="border-t">
                        <td className="px-3 py-2 font-medium">{row.name}</td>
                        <td className="px-3 py-2 text-muted-foreground">{row.employeeCode}</td>
                        <td className="px-3 py-2">{row.role}</td>
                        <td className="px-3 py-2">{formatTime(row.today?.checkInTime)}</td>
                        <td className="px-3 py-2">{formatTime(row.today?.checkOutTime)}</td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {row.enrolledAt ? format(new Date(row.enrolledAt), "dd MMM yyyy") : "—"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive"
                            onClick={() => void clearEnrollment(row.id, row.name)}
                          >
                            <X className="h-4 w-4 mr-1" />
                            Remove
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Dialog open={registerOpen} onOpenChange={(open) => (!open ? closeRegisterDialog() : setRegisterOpen(true))}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {registerMode === "reregister" ? "Re-register employee face" : "Register employee face"}
            </DialogTitle>
            <DialogDescription>
              Capture the face, then select the employee name already in the database.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="relative aspect-video rounded-lg overflow-hidden bg-slate-950 border">
              <video
                ref={regVideoRef}
                playsInline
                muted
                autoPlay
                className={`absolute inset-0 h-full w-full object-cover scale-x-[-1] ${regCameraOn ? "opacity-100" : "opacity-0 pointer-events-none"}`}
              />
              {!regCameraOn && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-white gap-2 p-4 text-center">
                  <Camera className="h-8 w-8 text-sky-300" />
                  <p className="text-xs text-slate-300">{regHint}</p>
                </div>
              )}
              {regCameraOn && (
                <div className="absolute bottom-2 left-0 right-0 text-center text-xs text-white bg-black/40 py-1">
                  {regHint} {regCount > 0 ? `(${regCount}/3)` : ""}
                </div>
              )}
            </div>
            <canvas ref={regCanvasRef} className="hidden" />
            {regCameraError && <p className="text-sm text-destructive">{regCameraError}</p>}

            <div className="flex gap-2">
              {!regCameraOn && !regDescriptor && (
                <Button onClick={() => void startRegCamera()} disabled={!modelsReady}>
                  Open camera
                </Button>
              )}
              {regCameraOn && (
                <Button variant="outline" onClick={stopRegCamera}>
                  Stop camera
                </Button>
              )}
              {regDescriptor && (
                <Badge className="self-center" variant="secondary">
                  Face captured
                </Badge>
              )}
              {regDescriptor && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setRegDescriptor(null);
                    setRegCount(0);
                    regSamplesRef.current = [];
                    void startRegCamera();
                  }}
                >
                  Recapture
                </Button>
              )}
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium">
                {registerMode === "reregister" ? "Select registered employee" : "Select employee name"}
              </label>
              <SearchableEmployeeSelect
                employees={selectableEmployees}
                value={selectedEmployeeId}
                onValueChange={setSelectedEmployeeId}
                placeholder="Search employee name…"
              />
              {selectableEmployees.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {registerMode === "reregister"
                    ? "No registered faces to update."
                    : "No active employees found in the database."}
                </p>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={closeRegisterDialog}>
              Cancel
            </Button>
            <Button onClick={() => void saveRegistration()} disabled={regBusy || !regDescriptor || !selectedEmployeeId}>
              {regBusy ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              {registerMode === "reregister" ? "Save re-registration" : "Register face"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
