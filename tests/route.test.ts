// T3.3b: day route data (lib/route.ts) against the fake Supabase.
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { PING_LIMIT, buildRoute, checkDate, isUuid, loadRoute } from "@/lib/route";

const NOW = new Date("2026-12-03T10:00:00Z"); // 15:30 IST on 2026-12-03
const TODAY = "2026-12-03";
const OFFICER = "00000000-0000-4000-8000-000000000a02";
const ADMIN = "00000000-0000-4000-8000-000000000a01";
const SHOP = "00000000-0000-4000-8000-0000000005a1";
const ATT = "00000000-0000-4000-8000-0000000007a1";
const START = "2026-12-03T03:30:00Z"; // 09:00 IST
const at = (min: number) => new Date(Date.parse(START) + min * 60_000).toISOString();

async function setup(opts: { att?: Record<string, unknown> | null; pings?: number[]; visits?: Record<string, unknown>[]; date?: string } = {}) {
  const fake = createFake({ anonKey: "k" });
  const t = fake.state.tables;
  t.profiles = [
    { id: OFFICER, full_name: "Ravi Kumar", role: "officer", active: true },
    { id: ADMIN, full_name: "Asha Admin", role: "admin", active: true },
  ];
  t.attendance =
    opts.att === null
      ? []
      : [{ id: ATT, officer_id: OFFICER, work_date: opts.date ?? TODAY, checked_in_at: START, checkin_lat: 12.9, checkin_lng: 77.6, work_started_at: START, work_ended_at: null, ...opts.att }];
  t.location_pings = (opts.pings ?? []).map((m) => ({ officer_id: OFFICER, lat: 12.9 + m * 0.0001, lng: 77.6, accuracy_m: 10, recorded_at: at(m) }));
  t.shops = [{ id: SHOP, name: "Sri <b>Stores</b>", lat: 12.91, lng: 77.61 }];
  t.visits = opts.visits ?? [];
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const u = fake.addUser({ email: "asha@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  return { fake, db };
}
const every = (from: number, to: number, step = 2) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);
const visit = (min: number, outcome = "order") => ({ attendance_id: ATT, shop_id: SHOP, outcome, order_value: outcome === "order" ? 500 : null, lat: 12.91, lng: 77.61, created_at: at(min) });

describe("checkDate", () => {
  it("accepts today and 29 days ago, rejects 30 days ago, the future and junk", () => {
    expect(checkDate(TODAY, NOW)).toBe("ok");
    expect(checkDate("2026-11-04", NOW)).toBe("ok"); // 29 days
    expect(checkDate("2026-11-03", NOW)).toBe("window"); // 30 days
    expect(checkDate("2026-12-04", NOW)).toBe("window");
    for (const v of ["2026-02-30", "x", "", undefined, "2026-12-3"]) expect(checkDate(v, NOW)).toBe("window");
  });
  it("uses the IST day, not UTC", () => {
    expect(checkDate("2026-12-04", new Date("2026-12-03T19:00:00Z"))).toBe("ok"); // 00:30 IST next day
  });
});

describe("loadRoute", () => {
  it("rejects a missing, malformed, unknown or admin officer id with choose", async () => {
    const { db } = await setup();
    for (const o of [undefined, "", "../../x", "not-a-uuid", "00000000-0000-4000-8000-0000000000ff", ADMIN]) {
      expect(await loadRoute(db, o, TODAY, NOW)).toEqual({ kind: "choose" });
    }
    expect(isUuid(OFFICER)).toBe(true);
  });
  it("gives the window state for the future and 30 days ago", async () => {
    const { db } = await setup();
    expect((await loadRoute(db, OFFICER, "2026-12-04", NOW)).kind).toBe("window");
    expect((await loadRoute(db, OFFICER, "2026-11-03", NOW)).kind).toBe("window");
  });
  it("gives the error state when the attendance query fails", async () => {
    const { db } = await setup();
    const bad = { from: (t: string) => (t === "attendance" ? { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "boom" } }) }) }) }) } : db.from(t)) };
    expect(await loadRoute(bad as never, OFFICER, TODAY, NOW)).toEqual({ kind: "error" });
  });
  it("accepts 29 days ago (then not checked in without attendance)", async () => {
    const { db } = await setup({ att: null });
    expect(await loadRoute(db, OFFICER, "2026-11-04", NOW)).toEqual({ kind: "not_checked_in", date: "2026-11-04" });
  });
  it("zero pings but visits: one whole-window gap, visits kept", async () => {
    const { db } = await setup({ visits: [visit(30), visit(90, "not_converted")] });
    const r = await loadRoute(db, OFFICER, TODAY, NOW);
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.data.segments).toEqual([]);
    expect(r.data.visits.map((v) => [v.n, v.outcome])).toEqual([[1, "order"], [2, "not_converted"]]);
    expect(r.data.orders).toBe(1);
    expect(r.data.gaps).toHaveLength(1);
    expect(r.data.gaps[0]!.label).toBe("Location off 09:00–15:30 (390 min)");
    expect(r.data.offSince).toBe("09:00");
    expect(r.data.km).toBe(0);
  });
  it("tracking off all day (past day, work ended) is one gap and no 'since' header", async () => {
    const { db } = await setup({ date: "2026-12-02", att: { checked_in_at: "2026-12-02T03:30:00Z", work_started_at: "2026-12-02T03:30:00Z", work_ended_at: "2026-12-02T09:30:00Z" } });
    const r = await loadRoute(db, OFFICER, "2026-12-02", NOW);
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.data.gaps.map((g) => g.label)).toEqual(["Location off 09:00–15:00 (360 min)"]);
    expect(r.data.offSince).toBeNull();
    expect(r.data.fieldMinutes).toBe(360);
  });
  it("three screen-lock gaps, leading and trailing included, are listed and drawn dashed", async () => {
    // pings 10-20, 40-50, 80-90, 130-140; leading gap 0-10 (10 min), trailing from 140 to now (390)
    const pings = [...every(10, 20), ...every(40, 50), ...every(80, 90), ...every(130, 140)];
    const { db } = await setup({ pings });
    const r = await loadRoute(db, OFFICER, TODAY, NOW);
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.data.segments).toHaveLength(4);
    expect(r.data.gaps.map((g) => g.minutes)).toEqual([10, 20, 30, 40, 250]);
    expect(r.data.gaps.map((g) => g.line.length)).toEqual([2, 2, 2, 2, 0]); // trailing gap has no end position without a later visit
    expect(r.data.offSince).toBe("11:20");
  });
  it("km ignores gaps: two far-apart clusters add only their in-segment distance", async () => {
    const { db, fake } = await setup({ pings: [...every(0, 10)] });
    (fake.state.tables.location_pings as Record<string, unknown>[]).push({ officer_id: OFFICER, lat: 20, lng: 80, accuracy_m: 5, recorded_at: at(200) });
    const r = await loadRoute(db, OFFICER, TODAY, NOW);
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.data.km).toBeLessThan(0.2);
  });
  it("fetches at most 3000 pings, ascending", async () => {
    const pings = Array.from({ length: PING_LIMIT + 5 }, (_, i) => i / 10);
    const { db } = await setup({ pings });
    const r = await loadRoute(db, OFFICER, TODAY, NOW);
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.data.scrub.length).toBeLessThanOrEqual(PING_LIMIT);
    expect(r.data.scrub.map((p) => p.t)).toEqual([...r.data.scrub.map((p) => p.t)].sort((a, b) => a - b));
  });
  it("keeps shop names verbatim (rendered by textContent on the client)", async () => {
    const { db } = await setup({ visits: [visit(30)] });
    const r = await loadRoute(db, OFFICER, TODAY, NOW);
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.data.visits[0]!.name).toBe("Sri <b>Stores</b>");
  });
});

describe("buildRoute", () => {
  it("clips gaps to the work window: pings before start are ignored", () => {
    const d = buildRoute({
      date: TODAY, officerName: "R", now: NOW,
      att: { id: ATT, checked_in_at: START, checkin_lat: null, checkin_lng: null, work_started_at: START, work_ended_at: at(60) },
      pings: [{ lat: 1, lng: 1, accuracy_m: 5, recorded_at: "2026-12-03T00:00:00Z" }, { lat: 1, lng: 1, accuracy_m: 5, recorded_at: at(30) }],
      visits: [], shops: [],
    });
    expect(d.gaps.map((g) => g.minutes)).toEqual([30, 30]);
    expect(d.end).toBe(at(60));
  });
  it("truncated fetch: no trailing gap past the last ping, no 'off since', flagged", () => {
    const att = { id: ATT, checked_in_at: START, checkin_lat: null, checkin_lng: null, work_started_at: START, work_ended_at: null };
    const pings = [0, 2, 4].map((m) => ({ lat: 1 + m * 0.0001, lng: 1, accuracy_m: 5, recorded_at: at(m) }));
    const full = buildRoute({ date: TODAY, officerName: "R", now: NOW, att, pings, visits: [], shops: [] });
    expect(full.gaps).toHaveLength(1);
    const cut = buildRoute({ date: TODAY, officerName: "R", now: NOW, att, pings, visits: [], shops: [], truncated: true });
    expect(cut.truncated).toBe(true);
    expect(cut.gaps).toEqual([]);
    expect(cut.offSince).toBeNull();
  });
});
