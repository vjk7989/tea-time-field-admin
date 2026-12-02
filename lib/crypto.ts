import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const PHONE_RE = /^[6-9]\d{9}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) return null;
  let s = raw.replace(/[\s-]/g, "");
  if (s.startsWith("+91")) s = s.slice(3);
  else if (s.length === 12 && s.startsWith("91")) s = s.slice(2);
  else if (s.startsWith("0")) s = s.slice(1);
  return PHONE_RE.test(s) ? s : null;
}

function requirePhone(p: unknown): string {
  if (typeof p !== "string" || !PHONE_RE.test(p)) throw new Error("phone must be normalised");
  return p;
}

export function encryptPhone(p: string, key: Buffer): string {
  requirePhone(p);
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("invalid key length");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(p, "utf8"), c.final(), c.getAuthTag()]);
  return `v1.${iv.toString("base64url")}.${ct.toString("base64url")}`;
}

export function decryptPhone(tok: string, key: Buffer): string | null {
  try {
    if (typeof tok !== "string") return null;
    const parts = tok.split(".");
    if (parts.length !== 3) return null;
    const [v, ivs, cts] = parts as [string, string, string];
    if (v !== "v1" || !B64URL_RE.test(ivs) || !B64URL_RE.test(cts)) return null;
    const iv = Buffer.from(ivs, "base64url");
    const raw = Buffer.from(cts, "base64url");
    if (iv.length !== 12 || raw.length <= 16) return null;
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function phoneHash(p: string, key: Buffer): string {
  requirePhone(p);
  if (!Buffer.isBuffer(key) || key.length < 32) throw new Error("invalid key length");
  return createHmac("sha256", key).update(p, "utf8").digest("hex");
}

export function maskPhone(p: string | null): string {
  if (typeof p !== "string" || !/^[6-9][0-9]{9}$/.test(p)) return "—";
  return `+91 •••••• ${p.slice(-4)}`;
}
