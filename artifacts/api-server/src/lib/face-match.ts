/** Squared Euclidean distance — faster for comparisons (skip Math.sqrt until needed). */
export function faceDistanceSq(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i]! - b[i]!;
    sum += d * d;
  }
  return sum;
}

export function faceDistance(a: number[], b: number[]): number {
  return Math.sqrt(faceDistanceSq(a, b));
}

/** face-api.js typically uses ~0.6; slightly stricter for attendance. */
export const FACE_MATCH_THRESHOLD = 0.55;
export const FACE_MATCH_THRESHOLD_SQ = FACE_MATCH_THRESHOLD * FACE_MATCH_THRESHOLD;

/** Minimum minutes after check-in before check-out is allowed. */
export const MIN_CHECKOUT_GAP_MINUTES = 0;

export function parseFaceDescriptor(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length < 64) return null;
    if (!parsed.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
    return parsed as number[];
  } catch {
    return null;
  }
}

export function isValidDescriptor(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length >= 64 &&
    value.length <= 256 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  );
}
