"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { assertSameOrigin, attemptLogin, MSG_UNAVAILABLE, safeNext } from "@/lib/auth";
import { clientIp, log } from "@/lib/security";
import { clearAuthCookies, createSupabase } from "@/lib/supabase/server";

export type LoginState = { error: string } | null;

export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  await assertSameOrigin();
  const username = form.get("username");
  const password = form.get("password");
  if (typeof username !== "string" || typeof password !== "string") return { error: MSG_UNAVAILABLE };

  await clearAuthCookies(); // a planted cookie is never reused (session fixation)
  const db = await createSupabase();
  const r = await attemptLogin(db, { username, password, ip: clientIp(await headers()) });
  if (!r.ok) {
    await clearAuthCookies();
    log("warn", "login_failed", { route: "/login", action: "login", code: r.retryAfter ? "rate_limited" : "refused" });
    return { error: r.error };
  }
  redirect(safeNext(form.get("next")));
}

export async function logout(): Promise<void> {
  await assertSameOrigin();
  const db = await createSupabase();
  await db.auth.signOut({ scope: "local" }).catch(() => undefined);
  await clearAuthCookies();
  redirect("/login");
}
