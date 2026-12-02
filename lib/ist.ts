const IST_OFFSET_MS = 330 * 60_000;

function shifted(d: Date): string {
  if (!Number.isFinite(d.getTime())) throw new Error("clock");
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString();
}

/** YYYY-MM-DD in IST (fixed +05:30, no tz database). */
export function istDate(d: Date): string {
  return shifted(d).slice(0, 10);
}

/** HH:MM in IST. */
export function istTime(d: Date): string {
  return shifted(d).slice(11, 16);
}

export function istToday(now: Date = new Date()): string {
  return istDate(now);
}
