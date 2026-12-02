// T3.3b edge cases for lib/route.ts: params at the edges (IST midnight, 29/30 days, impossible dates, case, arrays,
// traversal), ping data shapes (0/1 pings, exactly 300 s vs 301 s, out-of-window, unsorted, duplicates, teleports,
// midnight IST, 3k pings) and the §2.9 rules: a gap over 300 s is never simplified, never counted in km, and is
// clipped to the work window. Trailing gaps are dashed only when a later visit anchors them (accepted decision).
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { gaps as geoGaps, pathKm, segments, type Pt } from "@/lib/geo";
import { PING_LIMIT, buildRoute, checkDate, isUuid, loadRoute, type RouteData } from "@/lib/route";

const NOW = new Date("2026-12-03T10:00:00Z"); // 15:30 IST on 2026-12-03
const TODAY = "2026-12-03";
const OFFICER = "00000000-0000-4000-8000-000000000b02";
const INACTIVE = "00000000-0000-4000-8000-000000000b03";
const ADMIN = "00000000-0000-4000-8000-000000000b01";
const SHOP = "00000000-0000-4000-8000-0000000005b1";
const ATT = "00000000-0000-4000-8000-0000000007b1";
const START = "2026-12-03T03:30:00.000Z"; // 09:00 IST
const T0 = Date.parse(START);
const atS = (s: number) => new Date(T0 + s * 1000).toISOString();
const atM = (m: number) => atS(m * 60);

type Ping = { lat: number; lng: number; accuracy_m: number | null; recorded_at: string };
const ping = (s: number, lat = 12.9 + s * 0.000002, lng = 77.6, acc: number | null = 10): Ping => ({ lat, lng, accuracy_m: acc, recorded_at: atS(s) });
const att = (o: Record<string, unknown> = {}) => ({
  id: ATT,
  checked_in_at: START,
  checkin_lat: 12.9,
  checkin_lng: 77.6,
  work_started_at: START as string | null,
  work_ended_at: null as string | null,
  ...o,
});
type Visit = { shop_id: string; outcome: string; order_value: number | null; lat: number | null; lng: number | null; created_at: string };
const visitAt = (m: number, o: Partial<Visit> = {}): Visit => ({ shop_id: SHOP, outcome: "order", order_value: 100, lat: 12.95, lng: 77.65, created_at: atM(m), ...o });

function build(o: { pings?: Ping[]; visits?: Visit[]; att?: Record<string, unknown>; date?: string; now?: Date; shops?: { id: string; name: string; lat: number | null; lng: number | null }[] } = {}): RouteData {
  return buildRoute({
    date: o.date ?? TODAY,
    officerName: "R",
    att: att(o.att) as Parameters<typeof buildRoute>[0]["att"],
    pings: o.pings ?? [],
    visits: o.visits ?? [],
    shops: o.shops ?? [{ id: SHOP, name: "Shop", lat: 12.95, lng: 77.65 }],
    now: o.now ?? NOW,
  });
}
const toPts = (ps: Ping[]): Pt[] => ps.map((p) => ({ lat: p.lat, lng: p.lng, acc: p.accuracy_m, ts: new Date(p.recorded_at) }));
const round1 = (n: number) => Math.round(n * 10) / 10;

async function fakeDb(extra: { pings?: Ping[]; attendance?: Record<string, unknown>[] } = {}) {
  const fake = createFake({ anonKey: "k" });
  const t = fake.state.tables;
  t.profiles = [
    { id: OFFICER, full_name: "Ravi", role: "officer", active: true },
    { id: INACTIVE, full_name: "Gone", role: "officer", active: false },
    { id: ADMIN, full_name: "Asha", role: "admin", active: true },
  ];
  t.attendance = extra.attendance ?? [{ ...att(), officer_id: OFFICER, work_date: TODAY }];
  t.location_pings = (extra.pings ?? []).map((p) => ({ officer_id: OFFICER, ...p }));
  t.shops = [{ id: SHOP, name: "Shop", lat: 12.95, lng: 77.65 }];
  t.visits = [];
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const u = fake.addUser({ email: "asha@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  return { db, fake };
}

describe("params: officer", () => {
  it("isUuid rejects non-strings, arrays, traversal, braces, whitespace and near-misses", () => {
    for (const v of [null, undefined, 1, {}, [OFFICER], `${OFFICER} `, ` ${OFFICER}`, `{${OFFICER}}`, OFFICER.replace(/-/g, ""), `${OFFICER}0`, "../../x", `${OFFICER}/../x`, `${OFFICER.slice(0, -1)}g`]) {
      expect(isUuid(v), String(v)).toBe(false);
    }
    expect(isUuid(OFFICER.toUpperCase())).toBe(true);
  });
  it("an array officer param is never a UUID: choose, and no DB lookup error", async () => {
    const { db } = await fakeDb();
    expect(await loadRoute(db, [OFFICER], TODAY, NOW)).toEqual({ kind: "choose" });
  });
  it("an admin's id is choose even with attendance rows under it", async () => {
    const { db } = await fakeDb({ attendance: [{ ...att(), officer_id: ADMIN, work_date: TODAY }] });
    expect(await loadRoute(db, ADMIN, TODAY, NOW)).toEqual({ kind: "choose" });
  });
  it("an uppercase UUID does not throw (result is choose or the route)", async () => {
    const { db } = await fakeDb();
    const r = await loadRoute(db, OFFICER.toUpperCase(), TODAY, NOW);
    expect(["choose", "ok"]).toContain(r.kind);
  });
  it("an inactive officer's id still loads their (retained) day", async () => {
    const { db } = await fakeDb({ attendance: [{ ...att(), officer_id: INACTIVE, work_date: TODAY }] });
    expect((await loadRoute(db, INACTIVE, TODAY, NOW)).kind).toBe("ok");
  });
  it("an officer id is checked before the date: junk officer + junk date is choose, valid officer + junk date is window", async () => {
    const { db } = await fakeDb();
    expect((await loadRoute(db, "x", "../../etc", NOW)).kind).toBe("choose");
    expect(await loadRoute(db, OFFICER, "../../etc", NOW)).toEqual({ kind: "window", date: "../../etc" });
    expect(await loadRoute(db, OFFICER, [TODAY], NOW)).toEqual({ kind: "window", date: "" });
  });
});

describe("params: date (IST)", () => {
  const justBeforeMidnight = new Date("2026-12-03T18:29:59.999Z"); // 23:59:59.999 IST, Dec 3
  const midnight = new Date("2026-12-03T18:30:00.000Z"); // 00:00 IST, Dec 4
  it("tomorrow flips to today exactly at IST midnight", () => {
    expect(checkDate("2026-12-04", justBeforeMidnight)).toBe("window");
    expect(checkDate("2026-12-04", midnight)).toBe("ok");
  });
  it("today-29 is ok and today-30 is window on both sides of IST midnight", () => {
    expect(checkDate("2026-11-04", justBeforeMidnight)).toBe("ok");
    expect(checkDate("2026-11-03", justBeforeMidnight)).toBe("window");
    expect(checkDate("2026-11-05", midnight)).toBe("ok");
    expect(checkDate("2026-11-04", midnight)).toBe("window");
  });
  it("UTC date already tomorrow but IST still today? never: IST is ahead, so UTC 'today' is IST today or yesterday", () => {
    // 20:00 UTC Dec 3 = 01:30 IST Dec 4: Dec 4 ok, Dec 5 not.
    const t = new Date("2026-12-03T20:00:00Z");
    expect(checkDate("2026-12-04", t)).toBe("ok");
    expect(checkDate("2026-12-05", t)).toBe("window");
  });
  it("impossible, malformed, typed-wrong and traversal dates are window", () => {
    for (const v of ["2026-11-31", "2026-02-29", "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-32", "26-12-03", "2026-12-03T00:00", " 2026-12-03", "2026-12-03 ", "2026/12/03", "+02026-12-03", "../../etc/passwd", "2026-12-03/../..", "２０２６-１２-０３", null, 20261203, ["2026-12-03"], {}]) {
      expect(checkDate(v, NOW), String(v)).toBe("window");
    }
  });
  it("a real leap day inside the window is ok", () => {
    expect(checkDate("2028-02-29", new Date("2028-03-01T06:00:00Z"))).toBe("ok");
    expect(checkDate("2027-02-29", new Date("2027-03-01T06:00:00Z"))).toBe("window");
  });
});

describe("data shapes", () => {
  it("0 pings, work ended: one gap over the whole clipped window, no segments, km 0", () => {
    const d = build({ att: { work_ended_at: atM(120) } });
    expect(d.segments).toEqual([]);
    expect(d.scrub).toEqual([]);
    expect(d.km).toBe(0);
    expect(d.gaps.map((g) => [g.from, g.to])).toEqual([[START, atM(120)]]);
    expect(d.offSince).toBeNull();
  });
  it("0 pings and a window of exactly 300 s: no gap; 301 s: one gap", () => {
    expect(build({ att: { work_ended_at: atS(300) } }).gaps).toEqual([]);
    expect(build({ att: { work_ended_at: atS(301) } }).gaps).toHaveLength(1);
  });
  it("1 ping in the middle: one 1-point segment, leading and trailing gaps, km 0", () => {
    const d = build({ pings: [ping(3600)], att: { work_ended_at: atM(120) } });
    expect(d.segments).toEqual([[[ping(3600).lat, 77.6]]]);
    expect(d.km).toBe(0);
    expect(d.gaps.map((g) => g.minutes)).toEqual([60, 60]);
  });
  it("all pings outside the work window: treated as zero pings (one whole-window gap)", () => {
    const pings = [ping(-3600), ping(-60), ping(7300), ping(9000)];
    const d = build({ pings, att: { work_ended_at: atM(120) } });
    expect(d.segments).toEqual([]);
    expect(d.km).toBe(0);
    expect(d.gaps.map((g) => [g.from, g.to])).toEqual([[START, atM(120)]]);
  });
  it("pings exactly on the window edges are kept (inclusive) and close the gap", () => {
    const pings = [0, 120, 240, 360, 480, 600].map((s) => ping(s));
    const d = build({ pings, att: { work_ended_at: atS(600) } });
    expect(d.gaps).toEqual([]);
    expect(d.scrub).toHaveLength(6);
  });
  it("a gap of exactly 300 s is not a gap; 301 s is (segments, timeline and km agree)", () => {
    const at300 = build({ pings: [ping(0), ping(300, 12.901)], att: { work_ended_at: atS(300) } });
    expect(at300.segments).toHaveLength(1);
    expect(at300.gaps).toEqual([]);
    expect(at300.km).toBeGreaterThan(0); // 111 m in 300 s, inside the segment
    const at301 = build({ pings: [ping(0), ping(301, 12.901)], att: { work_ended_at: atS(301) } });
    expect(at301.segments).toHaveLength(2);
    expect(at301.gaps.map((g) => [g.from, g.to])).toEqual([[atS(0), atS(301)]]);
    expect(at301.gaps[0]!.label).toBe("Location off 09:00–09:05 (5 min)");
    expect(at301.km).toBe(0); // the hop across the gap is never counted
  });
  it("gaps are clipped to the work window: a gap straddling the start or end is cut at the edge", () => {
    // pings before start (-600..-300), then 900 s in; end at 1800, pings resume at 2400
    const pings = [ping(-600), ping(-300), ping(900), ping(960), ping(2400)];
    const d = build({ pings, att: { work_ended_at: atS(1800) } });
    expect(d.gaps.map((g) => [g.from, g.to])).toEqual([[atS(0), atS(900)], [atS(960), atS(1800)]]);
    expect(d.start).toBe(START);
    expect(d.end).toBe(atS(1800));
    for (const g of d.gaps) {
      expect(Date.parse(g.from)).toBeGreaterThanOrEqual(Date.parse(d.start));
      expect(Date.parse(g.to)).toBeLessThanOrEqual(Date.parse(d.end));
    }
  });
  it("a gap that clips to <= 300 s inside the window is dropped", () => {
    // last ping 200 s before end: trailing remainder is 200 s
    const d = build({ pings: [ping(0), ping(60), ping(1000)], att: { work_ended_at: atS(1200) } });
    expect(d.gaps.map((g) => [g.from, g.to])).toEqual([[atS(60), atS(1000)]]);
  });
  it("unsorted input and duplicate timestamps give the same route as sorted input", () => {
    const sorted = [0, 60, 120, 120, 180, 900, 960].map((s, i) => ping(s, 12.9 + i * 0.0001));
    const shuffled = [sorted[5]!, sorted[2]!, sorted[0]!, sorted[6]!, sorted[3]!, sorted[1]!, sorted[4]!];
    const a = build({ pings: sorted, att: { work_ended_at: atS(960) } });
    const b = build({ pings: shuffled, att: { work_ended_at: atS(960) } });
    expect(b.gaps).toEqual(a.gaps);
    expect(b.km).toBe(a.km);
    const ts = b.scrub.map((p) => p.t);
    expect(ts).toEqual([...ts].sort((x, y) => x - y));
  });
  it("duplicate timestamps at different places add no km (zero-time hop is a teleport)", () => {
    const d = build({ pings: [ping(0, 12.9), ping(0, 12.95), ping(60, 12.9)], att: { work_ended_at: atS(60) } });
    expect(d.km).toBe(0);
  });
  it("a teleport ping (null island) inside a segment adds no km", () => {
    const base = [0, 60, 120, 180].map((s, i) => ping(s, 12.9 + i * 0.001));
    const withJump = [...base.slice(0, 2), ping(90, 0, 0), ...base.slice(2)];
    const a = build({ pings: base, att: { work_ended_at: atS(180) } });
    const b = build({ pings: withJump, att: { work_ended_at: atS(180) } });
    expect(b.km).toBe(a.km);
  });
  it("a visit with no ping, no GPS and an unknown shop is still listed (no coordinates)", () => {
    const d = build({ visits: [visitAt(30, { shop_id: "00000000-0000-4000-8000-0000000005ff", lat: null, lng: null })], att: { work_ended_at: atM(60) } });
    expect(d.visits).toEqual([{ n: 1, name: "Unknown shop", outcome: "order", at: atM(30), lat: null, lng: null, value: 100 }]);
  });
  it("a visit without GPS falls back to the shop location", () => {
    const d = build({ visits: [visitAt(30, { lat: null, lng: null })] });
    expect([d.visits[0]!.lat, d.visits[0]!.lng]).toEqual([12.95, 77.65]);
  });
  it("an unknown outcome string never leaks through: it becomes not_converted", () => {
    const d = build({ visits: [visitAt(30, { outcome: "<script>alert(1)</script>" })] });
    expect(d.visits[0]!.outcome).toBe("not_converted");
    expect(d.orders).toBe(0);
  });
  it("visits are numbered by time even when given out of order", () => {
    const d = build({ visits: [visitAt(90, { outcome: "not_converted" }), visitAt(30), visitAt(60)] });
    expect(d.visits.map((v) => [v.n, v.at])).toEqual([[1, atM(30)], [2, atM(60)], [3, atM(90)]]);
  });
});

describe("gap lines (dashed)", () => {
  it("a leading gap is anchored at the check-in marker", () => {
    const d = build({ pings: [ping(900, 12.91), ping(960, 12.911)], att: { work_ended_at: atS(960) } });
    expect(d.gaps[0]!.line).toEqual([[12.9, 77.6], [12.91, 77.6]]);
  });
  it("a leading gap without a check-in position has no line", () => {
    const d = build({ pings: [ping(900, 12.91), ping(960, 12.911)], att: { work_ended_at: atS(960), checkin_lat: null, checkin_lng: null } });
    expect(d.gaps[0]!.line).toEqual([]);
  });
  it("a trailing gap with a later visit is anchored at that visit", () => {
    const d = build({ pings: [ping(0), ping(60, 12.901)], visits: [visitAt(30)], att: { work_ended_at: atM(60) } });
    expect(d.gaps.at(-1)!.line).toEqual([[12.901, 77.6], [12.95, 77.65]]);
  });
  it("a trailing gap whose only visit came before the gap is not drawn (no later visit anchors it)", () => {
    // visit at minute 0.5, pings to minute 1, then off until minute 60
    const d = build({ pings: [ping(0), ping(60, 12.901)], visits: [visitAt(0.5)], att: { work_ended_at: atM(60) } });
    expect(d.gaps).toHaveLength(1);
    expect(d.gaps[0]!.line).toEqual([]);
  });
  it("a gap where both ends sit at the same spot has no line (zero length)", () => {
    const d = build({ pings: [ping(0, 12.9, 77.6), ping(1000, 12.9, 77.6)], att: { work_ended_at: atS(1000) } });
    expect(d.gaps).toHaveLength(1);
    expect(d.gaps[0]!.line).toEqual([]);
  });
});

describe("km", () => {
  it("total km equals the sum of per-segment km, rounded to 0.1", () => {
    // three segments 2 km apart in latitude; each segment walks 0.0005 deg per minute
    const pings: Ping[] = [];
    for (const [off, base] of [[0, 12.9], [1800, 12.92], [3600, 12.94]] as const) {
      for (let i = 0; i < 20; i++) pings.push(ping(off + i * 60, base + i * 0.0005));
    }
    const d = build({ pings, att: { work_ended_at: atS(3600 + 19 * 60) } });
    expect(d.segments).toHaveLength(3);
    const segs = segments(toPts(pings));
    const perSeg = segs.reduce((s, seg) => s + pathKm(seg), 0);
    expect(d.km).toBe(round1(perSeg));
    expect(d.km).toBe(round1(pathKm(toPts(pings))));
    // the cross-gap hops (~2 km each) would add ~4 km if counted
    expect(d.km).toBeLessThan(3.5);
  });
  it("pings outside the window add no km", () => {
    const inside = [0, 60, 120].map((s, i) => ping(s, 12.9 + i * 0.0005));
    const outside = [ping(-120, 12.85), ping(-60, 12.86), ping(400, 12.95), ping(460, 12.96)];
    const a = build({ pings: inside, att: { work_ended_at: atS(300) } });
    const b = build({ pings: [...outside, ...inside], att: { work_ended_at: atS(300) } });
    expect(b.km).toBe(a.km);
  });
});

describe("midnight IST", () => {
  it("a past day ends at 00:00 IST next day: pings after midnight are not in the day", () => {
    const date = "2026-12-02";
    const s = Date.parse("2026-12-02T17:00:00Z"); // 22:30 IST
    const mid = Date.parse("2026-12-02T18:30:00Z"); // 00:00 IST Dec 3
    const p = (ms: number, lat: number): Ping => ({ lat, lng: 77.6, accuracy_m: 10, recorded_at: new Date(ms).toISOString() });
    const pings = [p(s, 12.9), p(s + 60_000, 12.9005), p(mid - 60_000, 12.901), p(mid + 60_000, 12.95), p(mid + 120_000, 12.96)];
    const d = build({ date, pings, att: { checked_in_at: new Date(s).toISOString(), work_started_at: new Date(s).toISOString() } });
    expect(d.end).toBe(new Date(mid).toISOString());
    expect(d.scrub.every((x) => x.t < mid)).toBe(true);
    expect(d.fieldMinutes).toBe(90);
    expect(d.offSince).toBeNull(); // not today
  });
  it("a ping at exactly 00:00:00 IST next day belongs to the next day, not this one", () => {
    const date = "2026-12-02";
    const s = Date.parse("2026-12-02T18:20:00Z"); // 23:50 IST
    const mid = Date.parse("2026-12-02T18:30:00Z");
    const pings = [s, s + 120_000, s + 240_000, s + 360_000, s + 480_000, mid].map((ms) => ({ lat: 12.9, lng: 77.6, accuracy_m: 10, recorded_at: new Date(ms).toISOString() }));
    const d = build({ date, pings, att: { checked_in_at: new Date(s).toISOString(), work_started_at: new Date(s).toISOString() } });
    expect(d.scrub.map((x) => x.t)).not.toContain(mid);
  });
  it("the window falls back to checked_in_at when work_started_at is null", () => {
    const d = build({ att: { work_started_at: null, checked_in_at: atM(30) }, pings: [ping(0), ping(60), ping(1800), ping(1860)] });
    expect(d.start).toBe(atM(30));
    expect(d.scrub.map((x) => x.t)).toEqual([Date.parse(atS(1800)), Date.parse(atS(1860))]);
    expect(d.offSince).toBeNull(); // not working until work starts
  });
});

describe("offSince", () => {
  it("working today and off now: since the last ping", () => {
    const d = build({ pings: [ping(0), ping(60)] });
    expect(d.offSince).toBe("09:01");
  });
  it("working today, last ping 300 s ago: not off; 301 s ago: off", () => {
    const now300 = new Date(T0 + 360_000);
    expect(build({ pings: [ping(0), ping(60)], now: now300 }).offSince).toBeNull();
    const now301 = new Date(T0 + 361_000);
    expect(build({ pings: [ping(0), ping(60)], now: now301 }).offSince).toBe("09:01");
  });
  it("work ended today: never 'since'", () => {
    expect(build({ pings: [ping(0), ping(60)], att: { work_ended_at: atM(120) } }).offSince).toBeNull();
  });
});

describe("very long day (3k pings)", () => {
  // 3000 pings at 10 s, with 5 screen-lock gaps of 6 min inserted: every gap must survive simplify.
  const pings: Ping[] = [];
  let s = 0;
  for (let i = 0; i < PING_LIMIT; i++) {
    if (i > 0 && i % 500 === 0) s += 360;
    pings.push(ping(s, 12.9 + Math.sin(i / 40) * 0.01, 77.6 + i * 0.00002));
    s += 10;
  }
  const end = atS(s - 10);
  it("builds in well under a second and keeps every gap after simplification", () => {
    const t = performance.now();
    const d = build({ pings, att: { work_ended_at: end }, now: new Date("2026-12-03T18:00:00Z") });
    const ms = performance.now() - t;
    expect(ms).toBeLessThan(1000);
    const expected = geoGaps(toPts(pings), 300, new Date(START), new Date(end));
    expect(expected).toHaveLength(5);
    expect(d.gaps.map((g) => [g.from, g.to])).toEqual(expected.map((g) => [g.from.toISOString(), g.to.toISOString()]));
    // the simplified points (what the map draws) open no new gap and close none
    const drawn: Pt[] = d.scrub.map((p) => ({ lat: p.lat, lng: p.lng, ts: new Date(p.t) }));
    expect(geoGaps(drawn, 300, new Date(START), new Date(end)).map((g) => g.from.getTime())).toEqual(expected.map((g) => g.from.getTime()));
    expect(d.segments).toHaveLength(6);
    expect(d.scrub.length).toBeLessThan(PING_LIMIT);
    expect(d.km).toBe(round1(pathKm(toPts(pings))));
    for (const g of d.gaps) expect(g.line).toHaveLength(2);
  });
});
