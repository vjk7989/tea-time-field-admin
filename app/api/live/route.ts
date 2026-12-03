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
  if (!user || user.app_metadata?.role !== "admin") {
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
    log("error", "live", { route: "/api/live", status: 500, code: "query_failed" });
    return reply({ error: "unavailable" }, 500);
  }
  return reply(rows, 200);
}
