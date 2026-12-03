import { NextResponse } from "next/server";
import { loadLive } from "@/lib/live";
import { RateLimiter, log } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const limiter = new RateLimiter(30, 60_000);

function reply(body: unknown, status: number, extra: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...extra } });
}

export async function GET() {
  const db = await createSupabase();
  const { data } = await db.auth.getUser();
  const user = data.user;
  // Same rule as requireAdmin(): an active profile with role admin; never a redirect.
  let admin = !!user && user.app_metadata?.role === "admin";
  if (user && admin) {
    const prof = await db.from("profiles").select("active,role").eq("id", user.id).abortSignal(AbortSignal.timeout(5000)).maybeSingle().then(
      (r) => r,
      (): { data: null; error: { message: string } } => ({ data: null, error: { message: "network" } }),
    );
    if (prof.error) {
      log("error", "live", { route: "/api/live", status: 503, code: "profile_unavailable" });
      return reply({ error: "unavailable" }, 503, { "Retry-After": "5" });
    }
    const p = prof.data as { active?: boolean; role?: string | null } | null;
    admin = !!p && p.active === true && (p.role == null || p.role === "admin");
  }
  if (!user || !admin) {
    log("warn", "live", { route: "/api/live", status: 401, code: "unauthorized" });
    return reply({ error: "unauthorized" }, 401);
  }
  const hit = limiter.hit(user.id);
  if (!hit.ok) {
    log("warn", "live", { route: "/api/live", status: 429, code: "rate_limited" });
    return reply({ error: "rate_limited" }, 429, { "Retry-After": String(hit.retryAfter) });
  }
  const rows = await loadLive(db);
  if (!rows) {
    log("error", "live", { route: "/api/live", status: 503, code: "query_failed" });
    return reply({ error: "unavailable" }, 503, { "Retry-After": "5" });
  }
  return reply(rows, 200);
}
