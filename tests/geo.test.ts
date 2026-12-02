import { describe, expect, it } from "vitest";
import { gaps, haversineM, pathKm, segments, simplify, type Pt } from "@/lib/geo";

const T0 = Date.UTC(2026, 0, 1, 4, 0, 0);
const pt = (s: number, lat = 12.9, lng = 77.6, acc?: number): Pt => ({
  lat,
  lng,
  ts: new Date(T0 + s * 1000),
  acc,
});

describe("haversineM", () => {
  it("is within 0.5% on known pairs", () => {
    const blrDel = haversineM({ lat: 12.9716, lng: 77.5946 }, { lat: 28.6139, lng: 77.209 });
    expect(Math.abs(blrDel / 1000 - 1740) / 1740).toBeLessThan(0.005);
    const lonPar = haversineM({ lat: 51.5074, lng: -0.1278 }, { lat: 48.8566, lng: 2.3522 });
    expect(Math.abs(lonPar / 1000 - 343.5) / 343.5).toBeLessThan(0.005);
    expect(haversineM({ lat: 1, lng: 1 }, { lat: 1, lng: 1 })).toBe(0);
  });
});

describe("segments / gaps", () => {
  it("300 s is not a gap, 301 s is", () => {
    expect(segments([pt(0), pt(300)])).toHaveLength(1);
    expect(segments([pt(0), pt(301)])).toHaveLength(2);
    expect(gaps([pt(0), pt(300)])).toHaveLength(0);
    expect(gaps([pt(0), pt(301)])).toHaveLength(1);
  });
  it("includes leading and trailing gaps", () => {
    const g = gaps([pt(1000), pt(1060)], 300, new Date(T0), new Date(T0 + 2000_000));
    expect(g).toHaveLength(2);
    expect(g[0]!.to.getTime()).toBe(T0 + 1000_000);
    expect(g[1]!.from.getTime()).toBe(T0 + 1060_000);
  });
  it("no pings gives one gap over the working time", () => {
    const g = gaps([], 300, new Date(T0), new Date(T0 + 3600_000));
    expect(g).toEqual([{ from: new Date(T0), to: new Date(T0 + 3600_000) }]);
    expect(gaps([])).toEqual([]);
  });
});

describe("pathKm", () => {
  it("sums within segments only and skips poor accuracy", () => {
    const a = pt(0, 12.9, 77.6);
    const b = pt(60, 12.901, 77.6);
    const c = pt(2000, 13.5, 77.6);
    const d = pt(2060, 13.501, 77.6);
    expect(pathKm([a, b, c, d])).toBeCloseTo((haversineM(a, b) + haversineM(c, d)) / 1000, 6);
    const bad = pt(30, 12.95, 77.6, 101);
    expect(pathKm([a, bad, b])).toBeCloseTo(haversineM(a, b) / 1000, 6);
    const edge = pt(30, 12.9005, 77.6, 100);
    expect(pathKm([a, edge, b])).toBeCloseTo(haversineM(a, b) / 1000, 3);
  });
  it("drops teleports above 150 km/h", () => {
    const km = pathKm([pt(0), pt(10, 13.9, 77.6), pt(20, 12.9005, 77.6)]);
    expect(km).toBeLessThan(0.1);
  });
});

describe("simplify", () => {
  it("keeps a 15-minute gap through 500 points and every segment endpoint", () => {
    const pts: Pt[] = [];
    for (let i = 0; i < 1500; i++) {
      pts.push(pt(i * 2, 12.9 + i * 1e-5, 77.6 + Math.sin(i / 20) * 1e-3));
    }
    const lastA = pts[pts.length - 1];
    for (let i = 0; i < 1500; i++) {
      pts.push(pt(3000 + 900 + i * 2, 12.92 + i * 1e-5, 77.6 + Math.sin(i / 20) * 1e-3));
    }
    const out = simplify(segments(pts));
    expect(out).toHaveLength(2);
    expect(out.flat().length).toBeLessThanOrEqual(500);
    expect(out[0]![0]).toBe(pts[0]);
    expect(out[0]!.at(-1)).toBe(lastA);
    expect(out[1]![0]).toBe(pts[1500]);
    expect(out[1]!.at(-1)).toBe(pts[2999]);
    const g = gaps(out.flat());
    expect(g).toHaveLength(1);
    expect(g[0]!.to.getTime() - g[0]!.from.getTime()).toBe(900_000 + 2000);
  });
  it("returns small inputs unchanged", () => {
    const s = [[pt(0), pt(10)]];
    expect(simplify(s)).toEqual(s);
  });
});

describe("performance", () => {
  it("processes 3000 points in under 200 ms", () => {
    const pts: Pt[] = [];
    for (let i = 0; i < 3000; i++) {
      pts.push(
        pt(i * 20 + Math.floor(i / 500) * 400, 12.9 + Math.sin(i / 50) * 0.01, 77.6 + i * 1e-5, 10),
      );
    }
    const t = performance.now();
    pathKm(pts);
    gaps(pts, 300, new Date(T0 - 1e6), new Date(T0 + 1e8));
    const out = simplify(segments(pts));
    expect(performance.now() - t).toBeLessThan(200);
    expect(out.flat().length).toBeLessThanOrEqual(500);
  });
});
