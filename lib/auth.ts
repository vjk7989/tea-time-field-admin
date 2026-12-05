import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { env } from "@/lib/env";
import { RateLimiter } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";

export type Admin = { id: string; username: string; fullName: string };

/** §2.3: exact matches only, so `/employees?x=1`, `//evil.com` and `https://evil.com` all fall back to `/`. */
export const ALLOWED_NEXT: ReadonlySet<string> = new Set(["/", "/employees", "/routes", "/visits", "/reports", "/analytics"]);

export function safeNext(v: unknown): string {
  return typeof v === "string" && ALLOWED_NEXT.has(v) ? v : "/";
}

export const MSG_WRONG = "Wrong username or password.";
export const MSG_REFUSED = "This account cannot sign in here.";
export const MSG_UNAVAILABLE = "Service unavailable. Please try again shortly.";

const EMAIL_DOMAIN = "users.field-assist.internal"; // ADR-003
const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;
const WINDOW_MS = 10 * 60_000;
const byUser = new RateLimiter(5, WINDOW_MS);
const byIp = new RateLimiter(20, WINDOW_MS);

const profileSchema = z.object({
  username: z.string(),
  full_name: z.string(),
  active: z.boolean(),
  role: z.string().nullish(),
});

type ProfileResult = { kind: "ok"; admin: Admin } | { kind: "refused" } | { kind: "unavailable" };

/** Loads the profile with the user's JWT (RLS applies). Missing, inactive or non-admin means refused. */
async function loadProfile(db: SupabaseClient, id: string): Promise<ProfileResult> {
  const { data, error } = await db.from("profiles").select("username,full_name,active,role").eq("id", id).maybeSingle();
  if (error) return { kind: "unavailable" };
  if (!data) return { kind: "refused" };
  const p = profileSchema.safeParse(data);
  if (!p.success) return { kind: "unavailable" };
  if (!p.data.active || (p.data.role != null && p.data.role !== "admin")) return { kind: "refused" };
  return { kind: "ok", admin: { id, username: p.data.username, fullName: p.data.full_name } };
}

export type LoginResult = { ok: true } | { ok: false; error: string; retryAfter?: number };

const isUnavailable = (e: { name?: string; status?: number }) =>
  e.name === "AuthRetryableFetchError" || (typeof e.status === "number" && (e.status === 0 || e.status >= 500));

/** Login service (§2.3). Every failure before the password is verified returns the same generic result. */
export async function attemptLogin(
  db: SupabaseClient,
  input: { username: string; password: string; ip: string },
): Promise<LoginResult> {
  const username = input.username.trim().toLowerCase();
  const key = `${username.slice(0, 64)}|${input.ip}`;
  const valid = USERNAME_RE.test(username) && input.password.length >= 1 && input.password.length <= 128;

  // Count the attempt up front (so concurrent guesses cannot slip past); undo it unless it was a failure.
  const u = byUser.hit(key);
  const i = u.ok ? byIp.hit(input.ip) : u;
  if (!u.ok || !i.ok) {
    if (u.ok) byUser.release(key);
    const wait = Math.max(u.retryAfter, i.retryAfter);
    return { ok: false, error: `Too many attempts, try again in ${Math.max(1, Math.ceil(wait / 60))} min`, retryAfter: wait };
  }
  const undo = () => {
    byUser.release(key);
    byIp.release(input.ip);
  };
  const signOut = () => db.auth.signOut({ scope: "local" }).catch(() => undefined);

  // A malformed username still makes the same GoTrue call (against a name no account can have: the
  // DB check needs 3+ characters), so the response time does not reveal it. Users are never looked up first.
  let res;
  try {
    res = await db.auth.signInWithPassword({ email: `${valid ? username : "x"}@${EMAIL_DOMAIN}`, password: valid ? input.password : "x" });
  } catch {
    undo();
    return { ok: false, error: MSG_UNAVAILABLE };
  }
  const { data, error } = res;
  if (error) {
    if (isUnavailable(error)) {
      undo();
      return { ok: false, error: MSG_UNAVAILABLE };
    }
    return { ok: false, error: error.code === "user_banned" ? MSG_REFUSED : MSG_WRONG };
  }
  if (!valid || data.user.app_metadata?.role !== "admin") {
    await signOut();
    return { ok: false, error: MSG_REFUSED };
  }
  const p = await loadProfile(db, data.user.id);
  if (p.kind !== "ok") {
    await signOut();
    return { ok: false, error: p.kind === "refused" ? MSG_REFUSED : MSG_UNAVAILABLE };
  }
  byUser.reset(key);
  byIp.release(input.ip);
  return { ok: true };
}

/**
 * For (admin) layouts and actions: the signed-in, active admin, or a redirect to /login.
 * In a Server Component the cookie clearing of signOut() is a no-op; middleware already handles the role case.
 */
export async function requireAdmin(): Promise<Admin> {
  const db = await createSupabase();
  const { data } = await db.auth.getUser();
  const user = data.user;
  if (!user) redirect("/login");
  if (user.app_metadata?.role !== "admin") {
    await db.auth.signOut({ scope: "local" }).catch(() => undefined);
    redirect("/login?e=role");
  }
  const p = await loadProfile(db, user.id);
  if (p.kind === "unavailable") throw new Error("profile_unavailable");
  if (p.kind === "refused") {
    await db.auth.signOut({ scope: "local" }).catch(() => undefined);
    redirect("/login?e=inactive");
  }
  return p.admin;
}

/** Origin check for the auth Server Actions on top of Next's own (§2.4). Browsers always send Origin on POST. */
export async function assertSameOrigin(): Promise<void> {
  const h = await headers();
  const origin = h.get("origin");
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const expected = env().PUBLIC_ORIGIN ?? (host ? `${h.get("x-forwarded-proto") ?? "http"}://${host}` : undefined);
  if (!origin || origin !== expected || h.get("sec-fetch-site") === "cross-site") throw new Error("forbidden_origin");
}
