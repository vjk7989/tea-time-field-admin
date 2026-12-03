import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { ALLOWED_NEXT } from "@/lib/auth";
import { env, supabaseOrigin } from "@/lib/env";
import { buildCsp, newNonce } from "@/lib/security";
import { AUTH_COOKIE, authCookieOptions, forceCookieOptions } from "@/lib/supabase/server";

// Node runtime because lib/security uses node:crypto.
export const config = {
  runtime: "nodejs",
  matcher: ["/((?!(?:_next/static|_next/image|icons|fonts)(?:/|$)|favicon\\.ico$).*)"],
};

const PROTECTED = ["/employees", "/routes", "/visits", "/reports", "/analytics"];
let cachedOrigin: string | undefined;

export async function middleware(req: NextRequest) {
  const e = env();
  cachedOrigin ??= supabaseOrigin();
  const nonce = newNonce();
  const csp = buildCsp(nonce, { supabaseOrigin: cachedOrigin, dev: process.env.NODE_ENV === "development" });
  const origin = e.PUBLIC_ORIGIN ?? req.nextUrl.origin;

  const forward = () => {
    const headers = new Headers(req.headers); // re-read: req.cookies.set updates the cookie header
    headers.set("x-nonce", nonce);
    headers.set("content-security-policy", csp);
    const r = NextResponse.next({ request: { headers } });
    r.headers.set("Content-Security-Policy", csp);
    return r;
  };
  let res = forward();

  const supabase = createServerClient(e.SUPABASE_URL, e.SUPABASE_ANON_KEY, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll: () => req.cookies.getAll(),
      setAll(list) {
        for (const { name, value } of list) req.cookies.set(name, value);
        res = forward();
        for (const { name, value, options } of list) res.cookies.set(name, value, forceCookieOptions(options));
      },
    },
  });

  // Carries the refreshed or cleared auth cookies onto a redirect.
  const go = (path: string) => {
    const r = NextResponse.redirect(new URL(path, origin));
    for (const c of res.cookies.getAll()) r.cookies.set(c);
    r.headers.set("Content-Security-Policy", csp);
    return r;
  };

  // Validates the session with GoTrue (a logged-out or revoked session fails here) and refreshes cookies.
  const { data, error } = await supabase.auth.getUser();
  if (error?.name === "AuthRetryableFetchError") {
    return new NextResponse("Service unavailable", { status: 503, headers: { "Content-Security-Policy": csp, "Retry-After": "5" } });
  }
  const user = data.user;
  const path = req.nextUrl.pathname;

  if (path === "/login") return user && user.app_metadata?.role === "admin" && req.method === "GET" ? go("/") : res;
  if (!user) {
    if (path === "/api" || path.startsWith("/api/")) {
      return new NextResponse(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", "Content-Security-Policy": csp } });
    }
    // A Server Action POST cannot follow a redirect (Next shows an error page, e.g. logout from a second tab), so
    // it passes through: logout is a no-op without a session, and every other action guards itself with requireAdmin().
    if (req.headers.has("next-action")) return res;
    // Only admin pages redirect; anything else falls through (an unknown path is a plain 404; "/" is protected above).
    if (path !== "/" && !PROTECTED.some((p) => path === p || path.startsWith(`${p}/`))) return res;
    return go(ALLOWED_NEXT.has(path) && path !== "/" ? `/login?next=${encodeURIComponent(path)}` : "/login");
  }
  if (user.app_metadata?.role !== "admin") {
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    for (const c of req.cookies.getAll()) if (c.name.startsWith(AUTH_COOKIE)) res.cookies.set(c.name, "", forceCookieOptions({ maxAge: 0 }));
    if (path === "/api" || path.startsWith("/api/")) {
      // API callers never get a redirect; the cleared auth cookies travel with the 401.
      const r = new NextResponse(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", "Content-Security-Policy": csp } });
      for (const c of res.cookies.getAll()) r.cookies.set(c);
      return r;
    }
    return go("/login?e=role");
  }
  return res;
}
