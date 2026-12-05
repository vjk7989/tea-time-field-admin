// Computed views: rebuilt from the base tables before every request, never persisted.
// Mirrors 008_employee_view.sql (employee_today_v) and 005_record_visit.sql (visits_v).
import type { FakeState, Row } from "../tests/fake-supabase/handler.ts";
import { haversineM, istDateOf } from "../demo/data.ts";

const IST_MS = 330 * 60_000;
const OFF_AFTER_MS = 300_000;
const MISMATCH_WINDOW_MS = 600_000;
const MISMATCH_PAIR_MS = 120_000;
const MISMATCH_M = 200;

export const VIEW_TABLES = ["employee_today_v", "visits_v"] as const;

export function rebuildViews(state: FakeState, now: Date): void {
  const t = (name: string): Row[] => state.tables[name] ?? [];
  const today = istDateOf(now.getTime());
  const dayStart = Date.parse(`${today}T00:00:00Z`) - IST_MS;
  const ms = (v: unknown) => Date.parse(String(v));

  const attendance = new Map<unknown, Row>();
  for (const a of t("attendance")) if (a.work_date === today) attendance.set(a.officer_id, a);
  const selfie = new Map<unknown, unknown>();
  for (const p of t("photos")) if (p.kind === "checkin_selfie" && !selfie.has(p.attendance_id)) selfie.set(p.attendance_id, p.path);
  const counts = new Map<unknown, { visits: number; orders: number }>();
  for (const v of t("visits")) {
    const c = counts.get(v.attendance_id) ?? { visits: 0, orders: 0 };
    c.visits++;
    if (v.outcome === "order") c.orders++;
    counts.set(v.attendance_id, c);
  }
  const lastPing = new Map<unknown, Row>();
  for (const p of t("location_pings")) {
    if (ms(p.recorded_at) < dayStart) continue;
    const prev = lastPing.get(p.officer_id);
    if (!prev || ms(p.recorded_at) >= ms(prev.recorded_at)) lastPing.set(p.officer_id, p);
  }

  // 014 location_mismatch: in the last 10 minutes a web and an app ping within 120 s of each other and over 200 m apart.
  const recent = new Map<unknown, { web: Row[]; app: Row[] }>();
  for (const p of t("location_pings")) {
    if (now.getTime() - ms(p.recorded_at) > MISMATCH_WINDOW_MS) continue;
    const e = recent.get(p.officer_id) ?? { web: [], app: [] };
    (p.source === "app" ? e.app : e.web).push(p);
    recent.set(p.officer_id, e);
  }
  const mismatch = (officer: unknown) => {
    const e = recent.get(officer);
    const ll = (r: Row) => ({ lat: Number(r.lat), lng: Number(r.lng) });
    return !!e && e.web.some((w) => e.app.some((a) => Math.abs(ms(w.recorded_at) - ms(a.recorded_at)) <= MISMATCH_PAIR_MS && haversineM(ll(w), ll(a)) > MISMATCH_M));
  };

  state.tables.employee_today_v = t("profiles")
    .filter((p) => p.role === "officer")
    .map((p) => {
      const a = attendance.get(p.id);
      const lp = lastPing.get(p.id);
      const c = a ? counts.get(a.id) : undefined;
      const working = !!a && !!a.work_started_at && !a.work_ended_at;
      const off = working && (!lp || now.getTime() - ms(lp.recorded_at) > OFF_AFTER_MS);
      return {
        id: p.id,
        username: p.username,
        full_name: p.full_name,
        hq: p.hq ?? null,
        active: p.active,
        attendance_id: a?.id ?? null,
        beat: a?.beat ?? null,
        distributor_name: a?.distributor_name ?? null,
        joint_working: a?.joint_working ?? null,
        joint_role: a?.joint_role ?? null,
        joint_name: a?.joint_name ?? null,
        checked_in_at: a?.checked_in_at ?? null,
        work_started_at: a?.work_started_at ?? null,
        work_ended_at: a?.work_ended_at ?? null,
        selfie_path: a ? (selfie.get(a.id) ?? null) : null,
        visits_today: c?.visits ?? 0,
        orders_today: c?.orders ?? 0,
        last_lat: lp?.lat ?? null,
        last_lng: lp?.lng ?? null,
        last_seen: lp?.recorded_at ?? null,
        status: !a ? "not_checked_in" : a.work_ended_at ? "finished" : a.work_started_at ? "working" : "checked_in",
        location_off_since: off ? (lp?.recorded_at ?? a?.work_started_at ?? null) : null,
        location_mismatch: mismatch(p.id),
      };
    });

  const att = new Map(t("attendance").map((a) => [a.id, a]));
  const shop = new Map(t("shops").map((s) => [s.id, s]));
  const prof = new Map(t("profiles").map((p) => [p.id, p]));
  state.tables.visits_v = t("visits").flatMap((v) => {
    const a = att.get(v.attendance_id);
    const s = shop.get(v.shop_id);
    const p = prof.get(v.officer_id);
    if (!a || !s || !p) return [];
    return [{
      id: v.id,
      client_key: v.client_key,
      officer_id: v.officer_id,
      officer_name: p.full_name,
      work_date: a.work_date,
      created_at: v.created_at,
      shop_id: v.shop_id,
      shop_name: s.name,
      shopkeeper_name: s.shopkeeper_name,
      area: s.area,
      phone_enc: s.phone_enc,
      outcome: v.outcome,
      order_notes: v.order_notes,
      order_value: v.order_value,
      not_converted_reason: v.not_converted_reason,
      audio_path: v.audio_path,
      lat: v.lat,
      lng: v.lng,
    }];
  });
}
