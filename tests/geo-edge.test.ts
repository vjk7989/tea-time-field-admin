import { describe, expect, it } from "vitest";
import {
  gaps,
  haversineM,
  pathKm,
  segments,
  simplify,
  workWindowEnd,
  type Gap,
  type Pt,
} from "@/lib/geo";

// Edge-case suite for T3.3a (geometry helpers) and the route thresholds in build-plan §2.9:
// route gap > 300 s strictly, teleport > 150 km/h, ping accuracy > 100 m skipped for km,
// simplify per segment to <= 500 keeping every gap boundary, km never across gaps.

const R_M = 6_371_008.8;
const T0 = Date.UTC(2026, 0, 1, 4, 0, 0);
const at = (ms: number) => new Date(T0 + ms);
const pt = (s: number, lat = 12.9, lng = 77.6, acc?: number | null): Pt => ({
  lat,
  lng,
  ts: new Date(T0 + s * 1000),
  acc,
});
const ptMs = (ms: number, lat = 12.9, lng = 77.6): Pt => ({ lat, lng, ts: at(ms) });
const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);
const gapMs = (g: Gap[]) => g.map((x) => [x.from.getTime(), x.to.getTime()]);

/** Seeded PRNG (mulberry32) so random tracks are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Independent WGS84 Vincenty inverse distance (m), used as reference for route km. */
function vincentyM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const A = 6378137;
  const f = 1 / 298.257223563;
  const B = A * (1 - f);
  const r = (d: number) => (d * Math.PI) / 180;
  const L = r(b.lng - a.lng);
  const U1 = Math.atan((1 - f) * Math.tan(r(a.lat)));
  const U2 = Math.atan((1 - f) * Math.tan(r(b.lat)));
  const sU1 = Math.sin(U1), cU1 = Math.cos(U1), sU2 = Math.sin(U2), cU2 = Math.cos(U2);
  let lam = L;
  let sinS = 0, cosS = 0, sig = 0, cos2a = 0, cos2sm = 0;
  for (let i = 0; i < 200; i++) {
    const sl = Math.sin(lam), cl = Math.cos(lam);
    sinS = Math.hypot(cU2 * sl, cU1 * sU2 - sU1 * cU2 * cl);
    if (sinS === 0) return 0;
    cosS = sU1 * sU2 + cU1 * cU2 * cl;
    sig = Math.atan2(sinS, cosS);
    const sinA = (cU1 * cU2 * sl) / sinS;
    cos2a = 1 - sinA * sinA;
    cos2sm = cos2a === 0 ? 0 : cosS - (2 * sU1 * sU2) / cos2a;
    const C = (f / 16) * cos2a * (4 + f * (4 - 3 * cos2a));
    const prev = lam;
    lam = L + (1 - C) * f * sinA * (sig + C * sinS * (cos2sm + C * cosS * (-1 + 2 * cos2sm ** 2)));
    if (Math.abs(lam - prev) < 1e-12) break;
  }
  const u2 = (cos2a * (A * A - B * B)) / (B * B);
  const AA = 1 + (u2 / 16384) * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)));
  const BB = (u2 / 1024) * (256 + u2 * (-128 + u2 * (74 - 47 * u2)));
  const dS =
    BB * sinS * (cos2sm + (BB / 4) * (cosS * (-1 + 2 * cos2sm ** 2) -
      (BB / 6) * cos2sm * (-3 + 4 * sinS ** 2) * (-3 + 4 * cos2sm ** 2)));
  return B * AA * (sig - dS);
}

/** Random track: correlated random walk, 5-30 s pings, 0-3 gaps of 301 s..40 min. */
function randomTrack(rand: () => number): Pt[] {
  const n = 50 + Math.floor(rand() * 3000);
  const gapAt = new Set<number>();
  const nGaps = Math.floor(rand() * 4);
  for (let g = 0; g < nGaps; g++) gapAt.add(1 + Math.floor(rand() * (n - 1)));
  let t = 0;
  let lat = 12.9 + rand() * 0.1;
  let lng = 77.55 + rand() * 0.1;
  let hd = rand() * 2 * Math.PI;
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const dt = gapAt.has(i) ? 301 + Math.floor(rand() * 2100) : 5 + Math.floor(rand() * 26);
    if (i > 0) t += dt;
    hd += (rand() - 0.5) * 0.6;
    const step = (rand() * 8 * Math.min(dt, 30)) / 111_000; // <= 8 m/s
    lat += Math.cos(hd) * step;
    lng += Math.sin(hd) * step;
    out.push(pt(t, lat, lng, rand() < 0.1 ? null : Math.floor(rand() * 150)));
  }
  return out;
}

describe("empty, single and two-point inputs", () => {
  it("0 points: no segments, 0 km, no gaps, empty simplify", () => {
    expect(segments([])).toEqual([]);
    expect(pathKm([])).toBe(0);
    expect(gaps([])).toEqual([]);
    expect(simplify([])).toEqual([]);
    expect(simplify([] as Pt[][])).toEqual([]);
  });

  it("1 point: one segment, 0 km, no internal gaps, simplify keeps it", () => {
    const p = pt(0);
    expect(segments([p])).toEqual([[p]]);
    expect(pathKm([p])).toBe(0);
    expect(gaps([p])).toEqual([]);
    expect(simplify([p])).toEqual([[p]]);
    expect(simplify([p])[0]![0]).toBe(p);
  });

  it("1 point with start and end: leading and trailing gaps around the single ping", () => {
    const g = gaps([pt(1000)], 300, at(0), at(3_600_000));
    expect(gapMs(g)).toEqual([
      [T0, T0 + 1_000_000],
      [T0 + 1_000_000, T0 + 3_600_000],
    ]);
  });

  it("2 points: distance equals haversine of the pair", () => {
    const a = pt(0, 12.9, 77.6);
    const b = pt(60, 12.901, 77.6);
    expect(pathKm([a, b])).toBeCloseTo(haversineM(a, b) / 1000, 9);
    expect(segments([a, b])).toEqual([[a, b]]);
  });
});

describe("timestamp ordering and duplicates", () => {
  it("all points at an identical timestamp: one segment, no gaps, stationary km is 0", () => {
    const pts = [pt(0), pt(0), pt(0), pt(0)];
    expect(segments(pts)).toHaveLength(1);
    expect(gaps(pts)).toEqual([]);
    expect(pathKm(pts)).toBe(0);
  });

  it("identical timestamps with different positions: zero-time hops are teleports, km is finite 0", () => {
    const pts = [pt(0, 12.9, 77.6), pt(0, 12.901, 77.6), pt(0, 12.902, 77.6)];
    const km = pathKm(pts);
    expect(Number.isFinite(km)).toBe(true);
    expect(km).toBe(0);
  });

  it("duplicate timestamps inside a track do not create gaps or extra distance", () => {
    const a = pt(0, 12.9, 77.6);
    const b = pt(60, 12.901, 77.6);
    const bDup = pt(60, 12.901, 77.6);
    const c = pt(120, 12.902, 77.6);
    expect(gaps([a, b, bDup, c])).toEqual([]);
    expect(pathKm([a, b, bDup, c])).toBeCloseTo(pathKm([a, b, c]), 9);
  });

  it("unsorted input gives the same result as sorted; input not mutated", () => {
    // Decision R2: helpers sort a copy by ts.
    const a = pt(0, 12.9, 77.6);
    const b = pt(1000, 12.95, 77.6);
    const c = pt(500, 12.92, 77.6);
    const d = pt(560, 12.9205, 77.6);
    const unsorted = [a, b, d, c];
    const sorted = [a, c, d, b];
    expect(segments(unsorted)).toEqual(segments(sorted));
    expect(gapMs(gaps(unsorted))).toEqual(gapMs(gaps(sorted)));
    expect(gaps(unsorted)).toHaveLength(2);
    expect(gapMs(gaps(unsorted, 300, at(-100_000), at(2_000_000)))).toEqual(
      gapMs(gaps(sorted, 300, at(-100_000), at(2_000_000))),
    );
    expect(pathKm(unsorted)).toBeCloseTo(pathKm(sorted), 12);
    expect(pathKm(unsorted)).toBeCloseTo(haversineM(c, d) / 1000, 9);
    expect(simplify(unsorted)).toEqual(simplify(sorted));
    expect(unsorted).toEqual([a, b, d, c]); // input order not mutated
  });

  it("shuffled random track gives the same gaps, km and simplify as the sorted track", () => {
    const rand = rng(31);
    const p = randomTrack(rand);
    const shuffled = [...p];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }
    const before = [...shuffled];
    expect(gapMs(gaps(shuffled))).toEqual(gapMs(gaps(p)));
    expect(pathKm(shuffled)).toBeCloseTo(pathKm(p), 9);
    expect(simplify(shuffled)).toEqual(simplify(p));
    expect(shuffled).toEqual(before);
  });

  it("does not mutate the input arrays", () => {
    const pts = randomTrack(rng(7));
    const snap = pts.map((p) => ({ ...p, ts: new Date(p.ts) }));
    segments(pts);
    pathKm(pts);
    gaps(pts, 300, at(-1e6), at(1e9));
    simplify(pts, 100);
    expect(pts).toEqual(snap);
  });
});

describe("gap threshold is strictly > 300 s", () => {
  it("exactly 300 s is not a gap; 300.001 s is", () => {
    expect(gaps([ptMs(0), ptMs(300_000)])).toEqual([]);
    expect(gaps([ptMs(0), ptMs(300_001)])).toHaveLength(1);
    expect(segments([ptMs(0), ptMs(300_000)])).toHaveLength(1);
    expect(segments([ptMs(0), ptMs(300_001)])).toHaveLength(2);
    expect(gaps([ptMs(0), ptMs(299_999)])).toEqual([]);
  });

  it("leading gap: start to first ping exactly 300 s is not a gap; 300.001 s is", () => {
    expect(gaps([ptMs(300_000)], 300, at(0))).toEqual([]);
    const g = gaps([ptMs(300_001)], 300, at(0));
    expect(gapMs(g)).toEqual([[T0, T0 + 300_001]]);
  });

  it("trailing gap: last ping to end exactly 300 s is not a gap; 300.001 s is", () => {
    expect(gaps([ptMs(0)], 300, undefined, at(300_000))).toEqual([]);
    const g = gaps([ptMs(0)], 300, undefined, at(300_001));
    expect(gapMs(g)).toEqual([[T0, T0 + 300_001]]);
  });

  it("km is counted across exactly 300 s but not across 300.001 s", () => {
    const a = ptMs(0, 12.9, 77.6);
    const b300 = ptMs(300_000, 12.905, 77.6); // ~556 m in 300 s, slow
    const b301 = ptMs(300_001, 12.905, 77.6);
    expect(pathKm([a, b300])).toBeCloseTo(haversineM(a, b300) / 1000, 9);
    expect(pathKm([a, b301])).toBe(0);
  });
});

describe("gaps: screen locks, leading/trailing, work window", () => {
  it("3 screen-lock gaps: 3 gaps, 4 segments, km excludes the jumps across gaps", () => {
    const pts: Pt[] = [];
    let s = 0;
    const lat = (i: number) => 12.9 + i * 1e-4;
    let i = 0;
    for (let seg = 0; seg < 4; seg++) {
      for (let k = 0; k < 10; k++) pts.push(pt(s + k * 30, lat(i++), 77.6));
      s += 9 * 30 + 600; // 10-minute lock
    }
    expect(segments(pts)).toHaveLength(4);
    const g = gaps(pts);
    expect(g).toHaveLength(3);
    for (const x of g) expect(x.to.getTime() - x.from.getTime()).toBe(600_000);
    let within = 0;
    for (const seg of segments(pts)) for (let k = 1; k < seg.length; k++) within += haversineM(seg[k - 1]!, seg[k]!);
    expect(pathKm(pts)).toBeCloseTo(within / 1000, 9);
    let all = 0;
    for (let k = 1; k < pts.length; k++) all += haversineM(pts[k - 1]!, pts[k]!);
    expect(pathKm(pts)).toBeLessThan(all / 1000);
  });

  it("no pings with start and end: exactly one gap covering the whole working time", () => {
    expect(gapMs(gaps([], 300, at(0), at(8 * 3_600_000)))).toEqual([[T0, T0 + 8 * 3_600_000]]);
  });

  it("no pings, start only or end only: no gap (caller supplies end = workWindowEnd(now, endedAt))", () => {
    expect(gaps([], 300, at(0))).toEqual([]);
    expect(gaps([], 300, undefined, at(3_600_000))).toEqual([]);
  });

  it("no pings with end <= start: no gap (never a zero/negative interval)", () => {
    expect(gaps([], 300, at(1000), at(1000))).toEqual([]);
    expect(gaps([], 300, at(2000), at(1000))).toEqual([]);
  });

  it("no pings and a short shift (< 300 s): no gap (AC5 amended: window must exceed 300 s)", () => {
    expect(gaps([], 300, at(0), at(60_000))).toEqual([]);
  });

  it("no pings, window exactly 300 s: no gap", () => {
    expect(gaps([], 300, at(0), at(300_000))).toEqual([]);
  });

  it("no pings, window 300.001 s: one gap covering the whole window", () => {
    expect(gapMs(gaps([], 300, at(0), at(300_001)))).toEqual([[T0, T0 + 300_001]]);
  });

  it("trailing gap while working (end = now) vs finished (end = work_ended_at)", () => {
    const pts = [pt(0), pt(60), pt(120)];
    const endedAt = at(1_000_000);
    const nowWorking = at(420_001);
    const nowLater = at(5_000_000);
    const end = (now: Date, ended?: Date | null) => workWindowEnd(now, ended ?? null);
    // still working, now is exactly 300 s after last ping -> no gap yet
    expect(gaps(pts, 300, at(0), end(at(420_000)))).toHaveLength(0);
    // still working, 300.001 s after last ping -> trailing gap to now
    const w = gaps(pts, 300, at(0), end(nowWorking));
    expect(gapMs(w)).toEqual([[T0 + 120_000, T0 + 420_001]]);
    // finished: trailing gap stops at work_ended_at, not now
    const f = gaps(pts, 300, at(0), end(nowLater, endedAt));
    expect(gapMs(f)).toEqual([[T0 + 120_000, T0 + 1_000_000]]);
  });

  it("points before work start: pre-start gap is dropped, no leading gap, no negative interval", () => {
    // Decision R4: gaps are clipped to [startedAt, endAt].
    const pts = [pt(-600), pt(-30), pt(30)];
    const g = gaps(pts, 300, at(0), at(60_000));
    expect(g).toEqual([]);
  });

  it("gap straddling work start is clipped to start", () => {
    const pts = [pt(-600), pt(400), pt(460)];
    const g = gaps(pts, 300, at(0), at(600_000));
    expect(gapMs(g)).toEqual([[T0, T0 + 400_000]]);
  });

  it("gap straddling work start whose in-window part is <= 300 s is dropped", () => {
    // Ping-less time inside the window is only 200 s, so it is not a route gap.
    const pts = [pt(-600), pt(200), pt(260)];
    expect(gaps(pts, 300, at(0), at(500_000))).toEqual([]);
  });

  it("every gap lies inside [startedAt, endAt] and is positive (pings on both sides of the window)", () => {
    const pts = [pt(-3000), pt(-2000), pt(-100), pt(200), pt(1000), pt(5000), pt(9000)];
    const start = at(0);
    const end = at(4_000_000);
    const g = gaps(pts, 300, start, end);
    expect(g.length).toBeGreaterThan(0);
    for (const x of g) {
      expect(x.from.getTime()).toBeGreaterThanOrEqual(start.getTime());
      expect(x.to.getTime()).toBeLessThanOrEqual(end.getTime());
      expect(x.to.getTime()).toBeGreaterThan(x.from.getTime());
    }
    expect(gapMs(g)).toContainEqual([T0 + 200_000, T0 + 1_000_000]);
  });

  it("points after work end: gap straddling end is clipped to end", () => {
    const pts = [pt(0), pt(60), pt(4000)];
    const g = gaps(pts, 300, at(0), at(3_600_000));
    for (const x of g) expect(x.to.getTime()).toBeGreaterThan(x.from.getTime());
    expect(gapMs(g)).toEqual([[T0 + 60_000, T0 + 3_600_000]]);
  });

  it("points after work end: post-end gap between pings is dropped", () => {
    const pts = [pt(0), pt(60), pt(4000), pt(5000)];
    const g = gaps(pts, 300, at(0), at(120_000));
    expect(g).toEqual([]);
  });

  it("a custom minGapS is honoured by gaps, segments and pathKm", () => {
    const pts = [pt(0), pt(61, 12.9001)];
    expect(gaps(pts, 60)).toHaveLength(1);
    expect(segments(pts, 60)).toHaveLength(2);
    expect(pathKm(pts, 100, 60)).toBe(0);
    expect(pathKm(pts, 100, 300)).toBeGreaterThan(0);
  });
});

describe("workWindowEnd(now, endedAt) = min(now, endedAt ?? now)", () => {
  const wwe = workWindowEnd as unknown as (now: Date, endedAt?: Date | null) => Date;
  it("still working (endedAt null or undefined) returns now", () => {
    expect(wwe(at(5000), null).getTime()).toBe(T0 + 5000);
    expect(wwe(at(5000), undefined).getTime()).toBe(T0 + 5000);
    expect(wwe(at(5000)).getTime()).toBe(T0 + 5000);
  });
  it("finished in the past returns endedAt", () => {
    expect(wwe(at(9000), at(5000)).getTime()).toBe(T0 + 5000);
  });
  it("endedAt in the future (clock skew) is capped at now", () => {
    expect(wwe(at(5000), at(9000)).getTime()).toBe(T0 + 5000);
  });
  it("endedAt equal to now returns that instant", () => {
    expect(wwe(at(5000), at(5000)).getTime()).toBe(T0 + 5000);
  });
  it("feeds gaps: no pings while working gives one gap start -> now", () => {
    expect(gapMs(gaps([], 300, at(0), wwe(at(3_600_000), null)))).toEqual([[T0, T0 + 3_600_000]]);
  });
});

describe("haversineM extremes", () => {
  it("antimeridian: 179.5E to 179.5W on the equator is 1 degree, not 359", () => {
    const d = haversineM({ lat: 0, lng: 179.5 }, { lat: 0, lng: -179.5 });
    expect(rel(d, (R_M * Math.PI) / 180)).toBeLessThan(1e-9);
  });

  it("poles: same pole any longitude is 0; across the pole at 89N is 2 degrees", () => {
    expect(haversineM({ lat: 90, lng: 0 }, { lat: 90, lng: 135 })).toBeLessThan(1e-6);
    expect(haversineM({ lat: -90, lng: 10 }, { lat: -90, lng: -170 })).toBeLessThan(1e-6);
    const d = haversineM({ lat: 89, lng: 0 }, { lat: 89, lng: 180 });
    expect(rel(d, (2 * R_M * Math.PI) / 180)).toBeLessThan(1e-9);
    expect(rel(haversineM({ lat: 90, lng: 0 }, { lat: 0, lng: 0 }), (R_M * Math.PI) / 2)).toBeLessThan(1e-12);
  });

  it("antipodes return pi*R and never NaN (asin clamp)", () => {
    const d = haversineM({ lat: 0, lng: 0 }, { lat: 0, lng: 180 });
    expect(rel(d, Math.PI * R_M)).toBeLessThan(1e-12);
    const d2 = haversineM({ lat: 12.9716, lng: 77.5946 }, { lat: -12.9716, lng: -102.4054 });
    expect(Number.isNaN(d2)).toBe(false);
    expect(rel(d2, Math.PI * R_M)).toBeLessThan(1e-9);
  });

  it("is symmetric", () => {
    const a = { lat: 12.9716, lng: 77.5946 };
    const b = { lat: 28.6139, lng: 77.209 };
    expect(haversineM(a, b)).toBe(haversineM(b, a));
  });
});

describe("non-finite coordinates never yield NaN km", () => {
  const bads: Array<[string, number, number]> = [
    ["NaN lat", Number.NaN, 77.6],
    ["NaN lng", 12.9, Number.NaN],
    ["+Infinity lat", Number.POSITIVE_INFINITY, 77.6],
    ["-Infinity lng", 12.9, Number.NEGATIVE_INFINITY],
  ];
  for (const [name, lat, lng] of bads) {
    it(`${name} in the middle is skipped and km stays finite`, () => {
      const a = pt(0, 12.9, 77.6);
      const c = pt(120, 12.902, 77.6);
      const km = pathKm([a, pt(60, lat, lng), c]);
      expect(Number.isFinite(km)).toBe(true);
      expect(km).toBeCloseTo(haversineM(a, c) / 1000, 9);
    });
  }

  it("NaN coordinate as the first point of a segment does not zero the rest of the segment", () => {
    // DEFECT probe: the NaN point becomes the anchor, every later hop is NaN -> "teleport" -> dropped.
    const b = pt(60, 12.9, 77.6);
    const c = pt(120, 12.902, 77.6);
    const km = pathKm([pt(0, Number.NaN, Number.NaN), b, c]);
    expect(Number.isFinite(km)).toBe(true);
    expect(km).toBeCloseTo(haversineM(b, c) / 1000, 9);
  });

  it("Invalid Date timestamp never yields NaN km", () => {
    const bad: Pt = { lat: 12.901, lng: 77.6, ts: new Date(Number.NaN) };
    const km = pathKm([pt(0), bad, pt(120, 12.902)]);
    expect(Number.isFinite(km)).toBe(true);
  });
});

describe("teleport filter (> 150 km/h)", () => {
  it("chain A -> far B -> A' near A: B dropped, km counts A -> A'", () => {
    const a = pt(0, 12.9, 77.6);
    const b = pt(30, 13.4, 77.6); // ~55 km in 30 s
    const a2 = pt(60, 12.9005, 77.6);
    expect(pathKm([a, b, a2])).toBeCloseTo(haversineM(a, a2) / 1000, 9);
  });

  it("several consecutive teleports are all dropped, anchor survives", () => {
    const a = pt(0, 12.9, 77.6);
    const a2 = pt(120, 12.9008, 77.6);
    const km = pathKm([a, pt(30, 13.4, 77.6), pt(60, 14.0, 78), pt(90, 11.0, 76), a2]);
    expect(km).toBeCloseTo(haversineM(a, a2) / 1000, 9);
  });

  it("speed exactly at the limit is kept; 1% over is dropped", () => {
    const a = pt(0, 12.9, 77.6);
    const far = { lat: 12.95, lng: 77.6 };
    const d = haversineM(a, far);
    const sAt = (d / 1000 / 150) * 3600; // seconds to cover d at exactly 150 km/h
    const slow: Pt = { ...far, ts: at(Math.ceil(sAt * 1000)) }; // <= 150 km/h
    const fast: Pt = { ...far, ts: at(Math.floor((sAt / 1.01) * 1000)) }; // ~151.5 km/h
    expect(pathKm([a, slow])).toBeCloseTo(d / 1000, 9);
    expect(pathKm([a, fast])).toBe(0);
  });

  it("teleport at the first point: bogus first fix anchors the segment (accepted known limit R1)", () => {
    // KNOWN LIMIT (R1, accepted): spec keeps "the previous point as anchor"; with a bad FIRST fix
    // there is no good anchor, so later good points are dropped as teleports relative to it.
    const bogus = pt(0, 13.4, 77.6);
    const a = pt(30, 12.9, 77.6);
    const a2 = pt(60, 12.9005, 77.6);
    const a3 = pt(90, 12.901, 77.6);
    expect(pathKm([bogus, a, a2, a3])).toBe(0);
  });

  it("km is never counted across a gap even when the speed would pass the teleport filter", () => {
    const a = pt(0, 12.9, 77.6);
    const b = pt(1200, 12.95, 77.6); // ~5.5 km in 20 min = 16.7 km/h, plausible but across a gap
    expect(pathKm([a, b])).toBe(0);
  });
});

describe("accuracy filter (> 100 m skipped for km)", () => {
  const a = pt(0, 12.9, 77.6);
  const b = pt(120, 12.902, 77.6);
  const mid = (acc: number | null | undefined) => pt(60, 12.901, 77.601, acc);
  const via = haversineM(a, mid(null)) + haversineM(mid(null), b);

  it("acc null and undefined are counted", () => {
    expect(pathKm([a, mid(null), b])).toBeCloseTo(via / 1000, 9);
    expect(pathKm([a, mid(undefined), b])).toBeCloseTo(via / 1000, 9);
  });
  it("acc exactly 100 is counted", () => {
    expect(pathKm([a, mid(100), b])).toBeCloseTo(via / 1000, 9);
  });
  it("acc 100.1 is skipped", () => {
    expect(pathKm([a, mid(100.1), b])).toBeCloseTo(haversineM(a, b) / 1000, 9);
  });
  it("acc 0 is counted; all points inaccurate gives 0 km", () => {
    expect(pathKm([a, mid(0), b])).toBeCloseTo(via / 1000, 9);
    expect(pathKm([pt(0, 12.9, 77.6, 500), pt(60, 12.901, 77.6, 500)])).toBe(0);
  });
  it("an inaccurate point still keeps its gap boundary (gaps ignore accuracy)", () => {
    const g = gaps([pt(0, 12.9, 77.6, 500), pt(600, 12.9, 77.6, 500)]);
    expect(g).toHaveLength(1);
  });
});

describe("simplify", () => {
  const wiggle = (n: number, t0: number, lat0: number, dt = 2): Pt[] =>
    Array.from({ length: n }, (_, i) => pt(t0 + i * dt, lat0 + i * 1e-5, 77.6 + Math.sin(i / 20) * 1e-3));

  it("a 15-minute gap survives simplification of 10 000 points, boundary objects identical", () => {
    const A = wiggle(5000, 0, 12.9);
    const B = wiggle(5000, 5000 * 2 + 900, 12.96);
    const pts = [...A, ...B];
    const out = simplify(pts);
    expect(out).toHaveLength(2);
    expect(out.flat().length).toBeLessThanOrEqual(500);
    expect(out[0]![0]).toBe(A[0]);
    expect(out[0]!.at(-1)).toBe(A.at(-1));
    expect(out[1]![0]).toBe(B[0]);
    expect(out[1]!.at(-1)).toBe(B.at(-1));
    const orig = gaps(pts);
    expect(orig).toHaveLength(1);
    expect(gapMs(gaps(out.flat()))).toContainEqual(gapMs(orig)[0]);
  });

  it("output <= 500 when there are <= 250 segments (250 segments x 40 points)", () => {
    const pts: Pt[] = [];
    let t = 0;
    for (let s = 0; s < 250; s++) {
      for (let k = 0; k < 40; k++) pts.push(pt((t += 5), 12.9 + Math.sin(t) * 1e-3, 77.6 + t * 1e-6));
      t += 400;
    }
    const out = simplify(pts);
    expect(out).toHaveLength(250);
    expect(out.flat().length).toBeLessThanOrEqual(500);
    for (let s = 0; s < 250; s++) {
      expect(out[s]![0]).toBe(pts[s * 40]);
      expect(out[s]!.at(-1)).toBe(pts[s * 40 + 39]);
    }
  });

  it("uneven segment sizes (incl. 1-point segments, each < 300 s long) stay <= 500 and keep every boundary", () => {
    const rand = rng(42);
    const pts: Pt[] = [];
    let t = 0;
    const bounds: Pt[] = [];
    for (let s = 0; s < 120; s++) {
      const len = s % 7 === 0 ? 1 : 2 + Math.floor(rand() * 300);
      for (let k = 0; k < len; k++) {
        const p = pt((t += 0.5), 12.9 + rand() * 0.01, 77.6 + rand() * 0.01); // span < 300 s
        pts.push(p);
        if (k === 0 || k === len - 1) bounds.push(p);
      }
      t += 301;
    }
    const out = simplify(pts);
    expect(out.flat().length).toBeLessThanOrEqual(500);
    const kept = new Set(out.flat());
    for (const b of bounds) expect(kept.has(b)).toBe(true);
  });

  it("is idempotent: simplify(simplify(p)) equals simplify(p)", () => {
    const pts = [...wiggle(3000, 0, 12.9), ...wiggle(3000, 6000 + 900, 12.96)];
    const once = simplify(pts);
    expect(simplify(once)).toEqual(once);
    // also through a nested input of the same segments
    expect(simplify(segments(pts))).toEqual(once);
  });

  it("a straight line (< 300 s long) collapses to its two endpoints when budget is 2", () => {
    // 1000 pings over 249.75 s: removing interior points cannot open a > 300 s gap.
    const line = Array.from({ length: 1000 }, (_, i) => pt(i * 0.25, 12.9 + i * 1e-5, 77.6 + i * 1e-5));
    const out = simplify(line, 2);
    expect(out).toEqual([[line[0], line[999]]]);
  });

  it("a long straight line keeps a point at least every 300 s even past the budget (no-new-gap rule)", () => {
    // 1 h straight walk with 1 s pings, budget 2: needs >= 12 intervals of <= 300 s.
    const line = Array.from({ length: 3601 }, (_, i) => pt(i, 12.9 + i * 1e-6, 77.6));
    const out = simplify(line, 2).flat();
    expect(out[0]).toBe(line[0]);
    expect(out.at(-1)).toBe(line[3600]);
    expect(out.length).toBeGreaterThanOrEqual(13);
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.ts.getTime() - out[i - 1]!.ts.getTime()).toBeLessThanOrEqual(300_000);
    }
    expect(gaps(out)).toEqual([]);
  });

  it("zig-zag keeps every corner", () => {
    const corners: Pt[] = [];
    const pts: Pt[] = [];
    const nC = 11;
    let t = 0;
    for (let c = 0; c < nC - 1; c++) {
      const la0 = 12.9 + (c % 2 === 0 ? 0 : 0.01);
      const la1 = 12.9 + (c % 2 === 0 ? 0.01 : 0);
      for (let k = 0; k < 100; k++) {
        const f = k / 100;
        const p = pt(t++, la0 + (la1 - la0) * f, 77.6 + (c + f) * 0.005);
        pts.push(p);
        if (k === 0) corners.push(p);
      }
    }
    const lastP = pt(t, 12.9 + ((nC - 1) % 2 === 0 ? 0 : 0.01), 77.6 + (nC - 1) * 0.005);
    pts.push(lastP);
    corners.push(lastP);
    expect(segments(pts)).toHaveLength(1);
    const out = simplify(pts, 20).flat();
    expect(out.length).toBeLessThanOrEqual(20);
    const kept = new Set(out);
    for (const c of corners) expect(kept.has(c)).toBe(true);
  });

  it("many tiny segments: output exceeds 500 by the 2-per-segment minimum (documented)", () => {
    const pts: Pt[] = [];
    let t = 0;
    for (let s = 0; s < 400; s++) {
      for (let k = 0; k < 3; k++) pts.push(pt((t += 10), 12.9 + t * 1e-6, 77.6));
      t += 400;
    }
    const out = simplify(pts);
    expect(out).toHaveLength(400);
    expect(out.flat().length).toBe(800); // > 500: every gap boundary wins over the cap
    for (const seg of out) expect(seg).toHaveLength(2);
  });

  it("removing points must not invent gaps: straight 1 h walks with 10 s pings (deterministic)", () => {
    // 3 segments x 361 points; each walk is a straight line so DP keeps few interior points.
    const pts: Pt[] = [];
    let t = 0;
    for (let s = 0; s < 3; s++) {
      for (let k = 0; k <= 360; k++) pts.push(pt(t + k * 10, 12.9 + s * 0.05 + k * 1e-5, 77.6));
      t += 3600 + 900;
    }
    expect(gaps(pts)).toHaveLength(2);
    const out = simplify(pts);
    expect(gapMs(gaps(out.flat()))).toEqual(gapMs(gaps(pts)));
  });

  it("property: gaps(simplify(p)) == gaps(p) for 200 seeded random tracks", () => {
    const rand = rng(20261202);
    const failures: string[] = [];
    for (let i = 0; i < 200; i++) {
      const p = randomTrack(rand);
      const s = simplify(p);
      const flat = s.flat();
      const ok =
        JSON.stringify(gapMs(gaps(flat))) === JSON.stringify(gapMs(gaps(p))) &&
        JSON.stringify(gapMs(gaps(flat, 300, at(-3_600_000), at(3_600_000 * 30)))) ===
          JSON.stringify(gapMs(gaps(p, 300, at(-3_600_000), at(3_600_000 * 30))));
      if (!ok) failures.push(`track ${i}: ${gaps(p).length} gaps -> ${gaps(flat).length} after simplify`);
    }
    expect(failures).toEqual([]);
  });

  it("property: every original gap's two boundary points are kept and adjacent after simplify", () => {
    const rand = rng(99);
    for (let i = 0; i < 200; i++) {
      const p = randomTrack(rand);
      const flat = simplify(p).flat();
      const idx = new Map(flat.map((x, j) => [x, j]));
      for (let k = 1; k < p.length; k++) {
        if (p[k]!.ts.getTime() - p[k - 1]!.ts.getTime() > 300_000) {
          const ja = idx.get(p[k - 1]!);
          const jb = idx.get(p[k]!);
          expect(ja).toBeDefined();
          expect(jb).toBe(ja! + 1);
        }
      }
    }
  });
});

describe("performance and known route", () => {
  it("20 000 points through segments, gaps, pathKm, simplify in < 500 ms", () => {
    const pts: Pt[] = [];
    for (let i = 0; i < 20_000; i++) {
      pts.push(
        pt(i * 1.8 + Math.floor(i / 2000) * 600, 12.9 + Math.sin(i / 50) * 0.01, 77.6 + i * 1e-5, 10),
      );
    }
    const t = performance.now();
    segments(pts);
    gaps(pts, 300, at(-1e6), at(1e9));
    pathKm(pts);
    const out = simplify(pts);
    const ms = performance.now() - t;
    expect(ms).toBeLessThan(500);
    expect(out.flat().length).toBeLessThanOrEqual(500);
  });

  it("Bengaluru MG Road -> Indiranagar route km within 1% of a WGS84 reference", () => {
    // MG Road metro -> Trinity circle -> Halasuru -> CMH Road -> Indiranagar metro.
    const wp = [
      { lat: 12.9755, lng: 77.6066 },
      { lat: 12.9726, lng: 77.6197 },
      { lat: 12.976, lng: 77.6265 },
      { lat: 12.9785, lng: 77.6375 },
      { lat: 12.9784, lng: 77.6408 },
    ];
    let ref = 0;
    for (let i = 1; i < wp.length; i++) ref += vincentyM(wp[i - 1]!, wp[i]!);
    // densify: 10 s pings at ~25 km/h, acc 15 m
    const pts: Pt[] = [];
    let t = 0;
    for (let i = 1; i < wp.length; i++) {
      const a = wp[i - 1]!;
      const b = wp[i]!;
      const steps = Math.max(1, Math.round(vincentyM(a, b) / 70));
      for (let k = i === 1 ? 0 : 1; k <= steps; k++) {
        const f = k / steps;
        pts.push(pt(t, a.lat + (b.lat - a.lat) * f, a.lng + (b.lng - a.lng) * f, 15));
        t += 10;
      }
    }
    const km = pathKm(pts);
    expect(ref / 1000).toBeGreaterThan(3.5);
    expect(ref / 1000).toBeLessThan(5);
    expect(rel(km, ref / 1000)).toBeLessThan(0.01);
  });
});
