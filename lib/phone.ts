// Pure phone normalisation, shared by the server (lib/crypto.ts) and the visit form. No server-only, no crypto.
export const PHONE_RE = /^[6-9]\d{9}$/;

export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) return null;
  let s = raw.replace(/[\s-]/g, "");
  if (s.startsWith("+91")) s = s.slice(3);
  else if (s.length === 12 && s.startsWith("91")) s = s.slice(2);
  else if (s.startsWith("0")) s = s.slice(1);
  return PHONE_RE.test(s) ? s : null;
}
