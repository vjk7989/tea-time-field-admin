// T3.2: /api/live against the fake Supabase.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
let current: SupabaseClient;
vi.mock("@/lib/supabase/server", () => ({ createSupabase: async () => current }));

import { GET } from "@/app/api/live/route";

const ATT = "00000000-0000-4000-8000-0000000007c1";
/** Stand-in for the admin RPC order_totals_today (013): the IST-day sum itself is tested in tests/pg. */
const totals = (fake: ReturnType<typeof createFake>, rows: { officer_id: string; order_value: number | null }[]) =>
  fake.rpc("order_totals_today", () => rows);
const view = (o: Record<string, unknown>) => ({
  active: true,
  attendance_id: null,
  visits_today: 0,
  orders_today: 0,
  last_lat: null,
  last_lng: null,
  last_seen: null,
  location_off_since: null,
  status: "not_checked_in",
  ...o,
});

async function client(role: "admin" | "officer" | null, n: number) {
  const fake = createFake({ anonKey: "k" });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  if (role) {
    const u = fake.addUser({ email: `u${n}@users.field-assist.internal`, password: "pw-good", role });
    fake.state.tables.profiles = [{ id: u.id, username: `u${n}`, full_name: "Test", role, active: true }];
    await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  }
  totals(fake, []);
  return { fake, db };
}

let n = 0;
beforeEach(() => {
  n += 1; // a fresh admin id per test, so the per-admin rate limiter never carries over
});

describe("GET /api/live", () => {
  it("without a session or as an officer: 401, no-store", async () => {
    for (const role of [null, "officer"] as const) {
      const { db } = await client(role, n);
      current = db;
      const res = await GET();
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("returns the rows with value, location off and a missing location kept as null", async () => {
    const { fake, db } = await client("admin", n);
    current = db;
    const t = fake.state.tables;
    t.employee_today_v = [
      view({ id: "b", full_name: "Meena Sundaram", status: "working", attendance_id: ATT, visits_today: 3, orders_today: 2, last_lat: 9.9252, last_lng: 78.1198, last_seen: "2026-12-03T05:00:00Z", location_off_since: "2026-12-03T05:00:00Z" }),
      view({ id: "a", full_name: '<img src=x onerror="window.__xss=1">' }),
      view({ id: "c", full_name: "Gone", active: false }),
    ];
    totals(fake, [{ officer_id: "b", order_value: 1250 }]);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>[];
    expect(body.map((r) => r.id)).toEqual(["a", "b"]); // ordered by name; inactive hidden
    expect(Object.keys(body[1]!).sort()).toEqual(
      ["id", "name", "lat", "lng", "last_seen", "status", "visits", "orders", "location_off_since", "location_mismatch", "order_value"].sort(),
    );
    expect(body[1]).toMatchObject({ name: "Meena Sundaram", lat: 9.9252, lng: 78.1198, visits: 3, orders: 2, order_value: 1250, location_off_since: "2026-12-03T05:00:00Z" });
    expect(body[0]).toMatchObject({ name: '<img src=x onerror="window.__xss=1">', lat: null, lng: null, order_value: 0, location_off_since: null });
    expect(body[0]).toMatchObject({ location_mismatch: false }); // column missing on an older database reads as false
  });

  it("no officer has a location: 200 with null positions", async () => {
    const { fake, db } = await client("admin", n);
    current = db;
    fake.state.tables.employee_today_v = [view({ id: "a", full_name: "A One" }), view({ id: "b", full_name: "B Two" })];
    const body = (await (await GET()).json()) as { lat: unknown }[];
    expect(body).toHaveLength(2);
    expect(body.every((r) => r.lat === null)).toBe(true);
  });

  it("empty team: an empty array", async () => {
    const { db } = await client("admin", n);
    current = db;
    expect(await (await GET()).json()).toEqual([]);
  });

  it("rate-limits an admin at 30 per minute with Retry-After; another admin is unaffected", async () => {
    const { db } = await client("admin", n);
    current = db;
    for (let i = 0; i < 30; i++) expect((await GET()).status).toBe(200);
    const res = await GET();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(res.headers.get("cache-control")).toBe("no-store");
    current = (await client("admin", n + 1000)).db;
    expect((await GET()).status).toBe(200);
  });

  it("logs only reason codes", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { fake, db } = await client(null, n);
    current = db;
    fake.state.tables.employee_today_v = [view({ id: "a", full_name: "Secret Name" })];
    await GET();
    const text = out.mock.calls.map((c) => String(c[0])).join("");
    out.mockRestore();
    expect(text).toContain("unauthorized");
    expect(text).not.toContain("Secret Name");
  });
});
