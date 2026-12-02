export type Pt = { lat: number; lng: number; ts: Date; acc?: number | null };
export type Gap = { from: Date; to: Date };

const R_M = 6_371_008.8;
const TELEPORT_KMH = 150;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Valid points only (finite lat/lng, valid ts), sorted by ts. Never mutates the input. */
function clean(points: Pt[]): Pt[] {
  return points
    .filter(
      (p) =>
        Number.isFinite(p.lat) && Number.isFinite(p.lng) && Number.isFinite(p.ts.getTime()),
    )
    .sort((x, y) => x.ts.getTime() - y.ts.getTime());
}

function splitClean(pts: Pt[], minGapS: number): Pt[][] {
  const out: Pt[][] = [];
  let cur: Pt[] = [];
  for (const p of pts) {
    const prev = cur[cur.length - 1];
    if (prev && p.ts.getTime() - prev.ts.getTime() > minGapS * 1000) {
      out.push(cur);
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Split pings (sorted by ts, invalid ones skipped) wherever consecutive pings are more than minGapS apart. */
export function segments(points: Pt[], minGapS = 300): Pt[][] {
  return splitClean(clean(points), minGapS);
}

/**
 * Km summed per segment only; skips accuracy > maxAcc and hops faster than 150 km/h.
 * Known limit: a bad first fix (accuracy within maxAcc but wrong) anchors the segment;
 * start_work already requires accuracy <= 100 m, so this is accepted.
 */
export function pathKm(points: Pt[], maxAcc = 100, minGapS = 300): number {
  let m = 0;
  for (const seg of segments(points, minGapS)) {
    let prev: Pt | undefined;
    for (const p of seg) {
      if (p.acc != null && p.acc > maxAcc) continue;
      if (prev) {
        const d = haversineM(prev, p);
        const h = (p.ts.getTime() - prev.ts.getTime()) / 3_600_000;
        if (h <= 0 ? d === 0 : d / 1000 / h <= TELEPORT_KMH) m += d;
        else continue; // teleport: drop the point, keep the anchor
      }
      prev = p;
    }
  }
  return m / 1000;
}

function perpDist(p: Pt, a: Pt, b: Pt, k: number): number {
  const px = (p.lng - a.lng) * k;
  const py = p.lat - a.lat;
  const bx = (b.lng - a.lng) * k;
  const by = b.lat - a.lat;
  const len2 = bx * bx + by * by;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
  return Math.hypot(px - t * bx, py - t * by);
}

/** Best-first Douglas-Peucker: keep the n most significant points, both ends always. */
function reduce(seg: Pt[], n: number, lim: number): Pt[] {
  // The no-new-gap fix-up can add points; retry with a smaller DP budget so the
  // result stays near n whenever the gap rule allows it.
  let want = n;
  let res = reduceOnce(seg, want, lim);
  for (let i = 0; i < 3 && res.length > n && want > 2; i++) {
    want = Math.max(2, want - (res.length - n));
    res = reduceOnce(seg, want, lim);
  }
  return res;
}

function reduceOnce(seg: Pt[], n: number, lim: number): Pt[] {
  if (seg.length <= n || seg.length <= 2) return seg;
  const k = Math.cos(rad(seg[0]!.lat));
  const keep = new Set<number>([0, seg.length - 1]);
  type Iv = { lo: number; hi: number; idx: number; d: number };
  const mk = (lo: number, hi: number): Iv => {
    let idx = -1;
    let d = -1;
    for (let i = lo + 1; i < hi; i++) {
      const di = perpDist(seg[i]!, seg[lo]!, seg[hi]!, k);
      if (di > d) {
        d = di;
        idx = i;
      }
    }
    return { lo, hi, idx, d };
  };
  const ivs: Iv[] = [mk(0, seg.length - 1)];
  while (keep.size < n) {
    let best = -1;
    for (let i = 0; i < ivs.length; i++) {
      if (ivs[i]!.idx >= 0 && (best < 0 || ivs[i]!.d > ivs[best]!.d)) best = i;
    }
    if (best < 0) break;
    const iv = ivs.splice(best, 1)[0]!;
    keep.add(iv.idx);
    ivs.push(mk(iv.lo, iv.idx), mk(iv.idx, iv.hi));
  }
  // Never create a gap: if two kept neighbours are > lim apart, keep the latest
  // original point within lim of the earlier one (repeat until none remain).
  const idxs = [...keep].sort((x, y) => x - y);
  const out: number[] = [];
  for (let q = 0; q < idxs.length; q++) {
    let cur = idxs[q]!;
    out.push(cur);
    const next = idxs[q + 1];
    if (next === undefined) break;
    while (seg[next]!.ts.getTime() - seg[cur]!.ts.getTime() > lim) {
      let m = cur + 1;
      while (m + 1 < next && seg[m + 1]!.ts.getTime() - seg[cur]!.ts.getTime() <= lim) m++;
      out.push(m);
      cur = m;
    }
  }
  return out.map((i) => seg[i]!);
}

/**
 * Simplify each segment separately to about maxPoints in total. Both endpoints of
 * every segment are always kept, and extra points are kept wherever dropping them
 * would leave two kept neighbours more than minGapS apart, so simplify never creates
 * a gap (gaps(simplify(p).flat()) equals gaps(p)). The budget is exceeded when the
 * 2-per-segment minimum or that no-new-gap rule needs more points.
 */
export function simplify(points: Pt[] | Pt[][], maxPoints = 500, minGapS = 300): Pt[][] {
  const segs: Pt[][] =
    points.length > 0 && Array.isArray(points[0])
      ? (points as Pt[][])
      : segments(points as Pt[], minGapS);
  const lim = minGapS * 1000;
  const total = segs.reduce((s, x) => s + x.length, 0);
  if (total <= maxPoints) return segs;
  const base = segs.reduce((s, x) => s + Math.min(2, x.length), 0);
  const spare = Math.max(0, maxPoints - base);
  const extraPool = total - base;
  return segs.map((seg) => {
    const baseN = Math.min(2, seg.length);
    const extra =
      extraPool > 0 ? Math.floor((spare * (seg.length - baseN)) / extraPool) : 0;
    return reduce(seg, baseN + extra, lim);
  });
}

/** Earliest of now and the end of work: the right edge of the working window. */
export function workWindowEnd(now: Date, endedAt?: Date | null): Date {
  return endedAt && endedAt.getTime() < now.getTime() ? endedAt : now;
}

/**
 * Gaps > minGapS, including leading (startedAt to first ping) and trailing (last ping
 * to endAt). When startedAt/endAt are given every gap is clipped to that window and
 * clipped gaps no longer than minGapS (incl. those entirely outside) are dropped.
 * Pass endAt = workWindowEnd(now, work_ended_at).
 */
export function gaps(points: Pt[], minGapS = 300, startedAt?: Date, endAt?: Date): Gap[] {
  const lim = minGapS * 1000;
  const pts = clean(points);
  const lo = startedAt?.getTime() ?? -Infinity;
  const hi = endAt?.getTime() ?? Infinity;
  const out: Gap[] = [];
  const add = (from: Date, to: Date) => {
    const f = Math.max(from.getTime(), lo);
    const t = Math.min(to.getTime(), hi);
    if (t - f > lim) out.push({ from: new Date(f), to: new Date(t) });
  };
  if (pts.length === 0) {
    if (startedAt && endAt && endAt.getTime() - startedAt.getTime() > lim) {
      out.push({ from: startedAt, to: endAt }); // no pings: whole shift if > minGapS
    }
    return out;
  }
  const first = pts[0]!.ts;
  const last = pts[pts.length - 1]!.ts;
  if (startedAt && first.getTime() - lo > lim) add(startedAt, first);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!.ts;
    const b = pts[i]!.ts;
    if (b.getTime() - a.getTime() > lim) add(a, b);
  }
  if (endAt && hi - last.getTime() > lim) add(last, endAt);
  return out;
}
