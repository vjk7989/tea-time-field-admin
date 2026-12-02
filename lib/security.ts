import { isIP } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

/** §2.5 field CSP. `unsafe-eval` only in development. */
export function buildCsp(nonce: string, opts: { supabaseOrigin: string; dev?: boolean }): string {
  const script = `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ""}`;
  return [
    "default-src 'none'",
    script,
    `style-src 'self' 'nonce-${nonce}'`,
    `img-src 'self' data: blob: https://tile.openstreetmap.org ${opts.supabaseOrigin}`,
    `media-src ${opts.supabaseOrigin}`,
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

/** 128-bit base64 nonce. */
export const newNonce = (): string => randomBytes(16).toString("base64");

export function csrfToken(sessionId: string): string {
  const key = Buffer.from(env().CSRF_SECRET, "base64");
  return createHmac("sha256", key).update(sessionId).digest("base64url");
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function verifyCsrf(req: Request, sessionId: string): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
  const token = req.headers.get("x-csrf-token");
  const origin = req.headers.get("origin");
  if (!token || !sessionId || !origin || origin === "null") return false;
  if (!URL.canParse(req.url) || origin !== (env().PUBLIC_ORIGIN ?? new URL(req.url).origin)) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(csrfToken(sessionId));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Right-most non-empty X-Forwarded-For entry (N-14), else "unknown". */
export function clientIp(headers: Headers): string {
  const parts = (headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const last = parts.at(-1);
  if (!last) return "unknown";
  const bare = /^\[([^\]]+)\](?::\d+)?$/.exec(last)?.[1] ?? (/^[\d.]+:\d+$/.test(last) ? last.slice(0, last.lastIndexOf(":")) : last);
  return isIP(bare) ? last : "unknown";
}

/** In-memory sliding window. Only allowed hits are recorded. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private limit: number,
    private windowMs: number,
    private maxKeys = 10_000,
  ) {}

  hit(key: string, now = Date.now()): { ok: boolean; retryAfter: number } {
    // A stamp from a clock that has since stepped back is capped, so a key is never locked beyond one window.
    const recent = (this.hits.get(key) ?? []).map((t) => (t > now ? Math.min(t, this.windowMs) : t)).filter((t) => t > now - this.windowMs);
    this.hits.delete(key); // re-insert below so Map order stays least-recently-used first
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return { ok: false, retryAfter: Math.min(Math.ceil(this.windowMs / 1000), Math.max(1, Math.ceil((recent[0]! + this.windowMs - now) / 1000))) };
    }
    recent.push(now);
    this.hits.set(key, recent);
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value!);
    return { ok: true, retryAfter: 0 };
  }

  /** Forget a key (a successful login resets its failure count). */
  reset(key: string): void {
    this.hits.delete(key);
  }

  /** Drop the newest stamp of a key (an attempt that turned out not to be a failure). */
  release(key: string): void {
    const a = this.hits.get(key);
    if (!a) return;
    a.pop();
    if (!a.length) this.hits.delete(key);
  }
}

const LOG_KEYS = new Set(["reqId", "route", "action", "status", "ms", "code"]);

const REDACTIONS: RegExp[] = [
  /\b(?:Bearer|Basic)\s+\S+/gi,
  /[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+/g, // JWT-shaped
  /__(?:Host|Secure)-[\w-]+=\S+/g,
  /[\w-]+=[^;\s]*;/g, // cookie-like pairs
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, // email
  /\+?\d(?:[\s-]?\d){9,}/g, // 10+ digits, phones
];

function redact(v: unknown): unknown {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  let t: string;
  if (typeof v === "string") t = v;
  else {
    try {
      t = typeof v === "object" ? JSON.stringify(v) : String(v);
    } catch {
      t = "[unserialisable]";
    }
  }
  return REDACTIONS.reduce((x, re) => x.replace(re, "[redacted]"), t ?? "");
}

export function log(severity: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) if (LOG_KEYS.has(k)) safe[k] = redact(v);
  process.stdout.write(`${JSON.stringify({ severity, msg: redact(msg), ...safe })}
`);
}
