import type { SupabaseClient } from "@supabase/supabase-js";
import { gaps, haversineM, pathKm, segments, simplify, workWindowEnd, type Pt } from "@/lib/geo";
import { istTime, istToday } from "@/lib/ist";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
export const PING_LIMIT = 3000;
export const WINDOW_DAYS = 30;

export type LatLng = [number, number];
export type RouteVisit = {
  n: number;
  name: string;
  outcome: "order" | "not_converted";
  at: string;
  lat: number | null;
  lng: number | null;
  value: number | null;
};
export type RouteGap = { from: string; to: string; minutes: number; label: string; line: LatLng[] };
export type RouteData = {
  date: string;
  officerName: string;
  checkin: { at: string; lat: number; lng: number } | null;
  segments: LatLng[][];
  scrub: { t: number; lat: number; lng: number }[];
  gaps: RouteGap[];
  visits: RouteVisit[];
  km: number;
  fieldMinutes: number;
  orders: number;
  offSince: string | null;
  start: string;
  end: string;
  truncated: boolean;
};
export type RouteResult =
  | { kind: "choose" }
  | { kind: "window"; date: string }
  | { kind: "not_checked_in"; date: string }
  | { kind: "error" }
  | { kind: "ok"; data: RouteData };

export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

/** Valid ISO date within [IST today - 29, IST today]. Malformed dates are shown as the 30-day-window empty state too. */
export function checkDate(v: unknown, now: Date): "ok" | "window" {
  if (typeof v !== "string" || !ISO_RE.test(v)) return "window";
  const t = Date.parse(`${v}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== v) return "window";
  const today = Date.parse(`${istToday(now)}T00:00:00Z`);
  return t <= today && t >= today - (WINDOW_DAYS - 1) * DAY_MS ? "ok" : "window";
}

type AttRow = {
  id: string;
  checked_in_at: string;
  checkin_lat: number | null;
  checkin_lng: number | null;
  work_started_at: string | null;
  work_ended_at: string | null;
};
type PingRow = { lat: number; lng: number; accuracy_m: number | null; recorded_at: string };
type VisitRow = { shop_id: string; outcome: string; order_value: number | null; lat: number | null; lng: number | null; created_at: string };
type ShopRow = { id: string; name: string; lat: number | null; lng: number | null };

const ll = (p: { lat: number; lng: number }): LatLng => [p.lat, p.lng];
const dayEndOf = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS - IST_OFFSET_MS);

/** Pure: rows to map props. Gaps (> 300 s) are never simplified, never counted in km, and clipped to the work window. */
export function buildRoute(input: {
  date: string;
  officerName: string;
  att: AttRow;
  pings: PingRow[];
  visits: VisitRow[];
  shops: ShopRow[];
  now: Date;
  truncated?: boolean;
}): RouteData {
  const { att, now } = input;
  const startedAt = new Date(att.work_started_at ?? att.checked_in_at);
  const dayEnd = dayEndOf(input.date);
  const ended = att.work_ended_at ? new Date(att.work_ended_at) : null;
  const w = workWindowEnd(now, ended);
  const endAt = w.getTime() < dayEnd.getTime() ? w : dayEnd;
  const lo = startedAt.getTime();
  const hi = endAt.getTime();

  const pts: Pt[] = input.pings
    .map((p) => ({ lat: p.lat, lng: p.lng, acc: p.accuracy_m, ts: new Date(p.recorded_at) }))
    .filter((p) => p.ts.getTime() >= lo && p.ts.getTime() <= hi && p.ts.getTime() < dayEnd.getTime());
  const simple = simplify(segments(pts), 500);
  const flat = simple.flat();
  // Pings are capped: past the last fetched one we know nothing, so no trailing gap is drawn or counted.
  const truncated = input.truncated === true && pts.length > 0;
  const gapEnd = truncated ? pts[pts.length - 1]!.ts : endAt;
  const gs = gaps(pts, 300, startedAt, gapEnd);

  const checkin = att.checkin_lat != null && att.checkin_lng != null ? { lat: att.checkin_lat, lng: att.checkin_lng } : null;
  const shopById = new Map(input.shops.map((s) => [s.id, s]));
  const visits: RouteVisit[] = [...input.visits]
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((v, i) => {
      const s = shopById.get(v.shop_id);
      return {
        n: i + 1,
        name: s?.name ?? "Unknown shop",
        outcome: v.outcome === "order" ? "order" : "not_converted",
        at: v.created_at,
        lat: v.lat ?? s?.lat ?? null,
        lng: v.lng ?? s?.lng ?? null,
        value: v.order_value == null ? null : Number(v.order_value),
      };
    });

  const routeGaps: RouteGap[] = gs.map((g) => {
    const before = [...flat].reverse().find((p) => p.ts.getTime() <= g.from.getTime());
    const after = flat.find((p) => p.ts.getTime() >= g.to.getTime());
    const a = before ?? checkin;
    const later = [...visits].reverse().find((v) => v.lat != null && v.lng != null && Date.parse(v.at) >= g.from.getTime());
    const b = after ?? (later ? { lat: later.lat!, lng: later.lng! } : null);
    const line = a && b && haversineM(a, b) > 0 ? [ll(a), ll(b)] : [];
    const minutes = Math.round((g.to.getTime() - g.from.getTime()) / 60_000);
    return {
      from: g.from.toISOString(),
      to: g.to.toISOString(),
      minutes,
      label: `Location off ${istTime(g.from)}–${istTime(g.to)} (${minutes} min)`,
      line,
    };
  });

  const working = !ended && input.date === istToday(now) && att.work_started_at != null;
  const tail = gs[gs.length - 1];
  const offSince = working && tail && tail.to.getTime() === hi && !truncated ? istTime(tail.from) : null;

  return {
    date: input.date,
    officerName: input.officerName,
    checkin: checkin ? { at: att.checked_in_at, ...checkin } : null,
    segments: simple.map((s) => s.map(ll)),
    scrub: flat.map((p) => ({ t: p.ts.getTime(), lat: p.lat, lng: p.lng })),
    gaps: routeGaps,
    visits,
    km: Math.round(pathKm(pts) * 10) / 10,
    fieldMinutes: Math.max(0, Math.round((hi - lo) / 60_000)),
    orders: visits.filter((v) => v.outcome === "order").length,
    offSince,
    start: startedAt.toISOString(),
    end: endAt.toISOString(),
    truncated,
  };
}

/** Reads with the caller's (admin's) client; RLS applies. */
export async function loadRoute(db: SupabaseClient, officer: unknown, date: unknown, now: Date = new Date()): Promise<RouteResult> {
  if (!isUuid(officer)) return { kind: "choose" };
  officer = officer.toLowerCase();
  const { data: prof, error: profErr } = await db.from("profiles").select("id,full_name,role").eq("id", officer).eq("role", "officer").maybeSingle();
  if (profErr) return { kind: "error" };
  if (!prof) return { kind: "choose" };
  if (checkDate(date, now) !== "ok") return { kind: "window", date: typeof date === "string" ? date : "" };
  const day = date as string;
  const { data: att, error: attErr } = await db
    .from("attendance")
    .select("id,checked_in_at,checkin_lat,checkin_lng,work_started_at,work_ended_at")
    .eq("officer_id", officer)
    .eq("work_date", day)
    .maybeSingle();
  if (attErr) return { kind: "error" };
  if (!att) return { kind: "not_checked_in", date: day };
  const a = att as AttRow;
  const [pings, visits] = await Promise.all([
    db
      .from("location_pings")
      .select("lat,lng,accuracy_m,recorded_at")
      .eq("officer_id", officer)
      .gte("recorded_at", a.work_started_at ?? a.checked_in_at)
      .lt("recorded_at", dayEndOf(day).toISOString())
      .order("recorded_at", { ascending: true })
      .limit(PING_LIMIT + 1), // one extra row tells a capped fetch from a day of exactly 3000
    db
      .from("visits")
      .select("shop_id,outcome,order_value,lat,lng,created_at")
      .eq("attendance_id", a.id)
      .order("created_at", { ascending: true }),
  ]);
  if (pings.error || visits.error) return { kind: "error" };
  const pingRows = ((pings.data ?? []) as PingRow[]);
  const truncated = pingRows.length > PING_LIMIT;
  const vrows = (visits.data ?? []) as VisitRow[];
  const ids = [...new Set(vrows.map((v) => v.shop_id))];
  const shopsRes = ids.length ? await db.from("shops").select("id,name,lat,lng").in("id", ids) : null;
  if (shopsRes?.error) return { kind: "error" };
  const shops = shopsRes?.data ?? [];
  return {
    kind: "ok",
    data: buildRoute({
      date: day,
      officerName: String((prof as { full_name: string }).full_name),
      att: a,
      pings: pingRows.slice(0, PING_LIMIT),
      visits: vrows,
      shops: shops as ShopRow[],
      now,
      truncated,
    }),
  };
}
