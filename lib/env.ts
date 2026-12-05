import "server-only";
import { z } from "zod";

const b64Bytes = (min: number, exact = false) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((v) => {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v) || v.length % 4 !== 0) return false;
      const n = Buffer.from(v, "base64").length;
      return exact ? n === min : n >= min;
    });

const text = z.string().trim().min(1);

const optional = (s: z.ZodType<string>) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), s.optional());

/** https always; http only for loopback hosts (the e2e server runs under NODE_ENV=production on loopback). */
const urlOk = (v: string) => {
  if (!URL.canParse(v)) return false;
  const u = new URL(v);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  return u.protocol === "https:" || (local && u.protocol === "http:");
};
const originOk = (v: string) => {
  const u = URL.canParse(v) ? new URL(v) : null;
  return !!u && urlOk(v) && v === u.origin && !u.username && !u.password;
};

const build = () =>
  z.object({
  SUPABASE_URL: text.refine((v) => urlOk(v)),
  SUPABASE_ANON_KEY: text,
  CSRF_SECRET: b64Bytes(32),
  FIELD_ASSIST_DATA_KEY: b64Bytes(32, true),
  FIELD_ASSIST_HASH_KEY: b64Bytes(32),
  SUPABASE_SERVICE_ROLE_KEY: text,
  PUBLIC_ORIGIN: optional(text.refine((v) => originOk(v))),
  GEMINI_API_KEY: optional(text.refine((v) => !/[\s\x00-\x1f\x7f]/.test(v))),
  GEMINI_MODEL: optional(text.regex(/^[a-z0-9][a-z0-9.-]{0,63}$/).refine((v) => !v.includes(".."))),
  });

export type Env = z.infer<ReturnType<typeof build>>;

/** Validates process.env. The error names the variables, never their values. */
export function env(source: Record<string, string | undefined> = process.env): Env {
  const prod = source.NODE_ENV === "production";
  if (source.K_SERVICE && (source.E2E || source.GEMINI_FAKE_URL)) throw new Error("Invalid env: E2E/GEMINI_FAKE_URL on Cloud Run");
  const r = build().safeParse(source);
  if (r.success && prod && !r.data.PUBLIC_ORIGIN) throw new Error("Missing or invalid env: PUBLIC_ORIGIN");
  if (r.success && r.data.GEMINI_API_KEY && !r.data.GEMINI_MODEL) throw new Error("Missing or invalid env: GEMINI_MODEL");
  if (r.success) return r.data;
  const names = [...new Set(r.error.issues.map((i) => String(i.path[0])))];
  throw new Error(`Missing or invalid env: ${names.join(", ")}`);
}

/** Origin of SUPABASE_URL for the CSP; fails closed with the variable name only. */
export function supabaseOrigin(source: Record<string, string | undefined> = process.env): string {
  const v = (source.SUPABASE_URL ?? "").trim();
  if (!urlOk(v)) throw new Error("Missing or invalid env: SUPABASE_URL");
  return new URL(v).origin;
}

/** The assistant is on only when a (non-blank) key and a valid model are both set. */
export function assistantEnabled(source: Record<string, string | undefined> = process.env): boolean {
  const e = env(source);
  return !!e.GEMINI_API_KEY && !!e.GEMINI_MODEL;
}
