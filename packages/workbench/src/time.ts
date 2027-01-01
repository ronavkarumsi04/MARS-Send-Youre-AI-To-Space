/** Largest timestamp a JavaScript Date can represent, in milliseconds. */
export const MAX_DATE_MS = 8_640_000_000_000_000;

/** Validate an explicit millisecond time; null means invalid or out of Date range. */
export function validTimeMs(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_DATE_MS
  ) {
    return null;
  }
  return Math.trunc(value);
}

/** Same as validTimeMs, with Date.now() when no time was supplied. */
export function validNowMs(nowMs: number | undefined): number | null {
  return validTimeMs(nowMs === undefined ? Date.now() : nowMs);
}
