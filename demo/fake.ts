// Loads the demo dataset into the fake Supabase and registers stand-ins for the RPCs the admin pages call.
// Admin-specific (the dataset itself lives in demo/data.ts). Erasable TypeScript only; relative imports with .ts.
import type { Fake, FakeState, FakeUser } from "../tests/fake-supabase/handler.ts";
import { istDateOf, type Demo } from "./data.ts";

export const DEMO_EMAIL_DOMAIN = "users.field-assist.internal"; // ADR-003
export const DEMO_ADMIN_PASSWORD = "demo-admin-2026";
export const DEMO_OFFICER_PASSWORD = "demo-officer-2026";

type Row = Record<string, unknown>;
type Ctx = { user: FakeUser | null; role: string };

const DAY_MS = 86_400_000;
const IST_MS = 330 * 60_000;
const istMidnight = (date: string) => Date.parse(`${date}T00:00:00Z`) - IST_MS;

/** Users, tables (including the visits_v view as a table) and storage objects for fake.seed(). */
export function demoState(d: Demo): Pick<FakeState, "users" | "tables" | "storage"> {
  const users: FakeUser[] = d.profiles.map((p) => ({
    id: p.id,
    email: `${p.username}@${DEMO_EMAIL_DOMAIN}`,
    password: p.role === "admin" ? DEMO_ADMIN_PASSWORD : DEMO_OFFICER_PASSWORD,
    app_metadata: { role: p.role === "admin" ? "admin" : "officer" },
    user_metadata: { username: p.username, full_name: p.full_name, hq: p.hq ?? "" },
  }));
  const att = new Map(d.attendance.map((a) => [a.id, a]));
  const shop = new Map(d.shops.map((s) => [s.id, s]));
  const prof = new Map(d.profiles.map((p) => [p.id, p]));
  // public.visits_v (005): visits joined to attendance, shops and profiles.
  const visits_v = d.visits.map((v) => {
    const s = shop.get(v.shop_id)!;
    return {
      id: v.id,
      client_key: v.client_key,
      officer_id: v.officer_id,
      officer_name: prof.get(v.officer_id)!.full_name,
      work_date: att.get(v.attendance_id)!.work_date,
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
    };
  });
  const tables: FakeState["tables"] = {
    profiles: structuredClone(d.profiles),
    shops: structuredClone(d.shops),
    attendance: structuredClone(d.attendance),
    visits: structuredClone(d.visits),
    visits_v,
    photos: structuredClone(d.photos),
    location_pings: structuredClone(d.location_pings),
    daily_reports: structuredClone(d.daily_reports),
  };
  return { users, tables, storage: d.storage };
}

const isAdmin = (ctx: Ctx) => ctx.user?.app_metadata.role === "admin";
const need = (ctx: Ctx) => {
  if (!isAdmin(ctx)) throw new Error("not_admin");
};
const sum = (rows: Row[], f: (r: Row) => number) => rows.reduce((t, r) => t + f(r), 0);
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Stand-ins for reports_for_day, mark_report_read (009), analytics (010) and sales_summary (011). */
export function registerDemoRpcs(fake: Fake, now: () => Date = () => new Date()) {
  const t = (name: string): Row[] => (fake.state.tables[name] ??= []);
  const today = () => istDateOf(now().getTime());

  fake.rpc("reports_for_day", (args, ctx) => {
    need(ctx);
    const date = String(args.p_date);
    return t("profiles")
      .filter((p) => p.role === "officer" && p.active)
      .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)))
      .map((p) => {
        const a = t("attendance").find((x) => x.officer_id === p.id && x.work_date === date);
        const r = t("daily_reports").find((x) => x.officer_id === p.id && x.work_date === date);
        const status = r ? (r.sent_via === "auto" ? "auto_sent" : "sent") : !a ? "not_checked_in" : a.work_started_at ? "working" : "checked_in";
        return {
          officer_id: p.id,
          username: p.username,
          full_name: p.full_name,
          hq: p.hq ?? null,
          attendance_id: a?.id ?? null,
          checked_in_at: a?.checked_in_at ?? null,
          work_started_at: a?.work_started_at ?? null,
          work_ended_at: a?.work_ended_at ?? null,
          report_id: r?.id ?? null,
          sent_via: r?.sent_via ?? null,
          sent_at: r?.sent_at ?? null,
          read_at: r?.read_at ?? null,
          summary: r?.summary ?? null,
          status,
        };
      });
  });

  fake.rpc("mark_report_read", (args, ctx) => {
    need(ctx);
    const r = t("daily_reports").find((x) => x.id === args.p_id);
    if (!r) throw new Error("not_found");
    r.read_at ??= now().toISOString();
    return r;
  });

  const perOfficer = (start: number, end: number, only: string | null) =>
    t("profiles")
      .filter((p) => p.role === "officer" && (only === null || p.id === only))
      .map((p) => {
        const vs = t("visits").filter((v) => v.officer_id === p.id && String(v.created_at) >= new Date(start).toISOString() && String(v.created_at) < new Date(end).toISOString());
        return { p, vs };
      })
      .filter(({ p, vs }) => p.active || vs.length > 0)
      .sort((a, b) => String(a.p.full_name).localeCompare(String(b.p.full_name)))
      .map(({ p, vs }) => {
        const orders = vs.filter((v) => v.outcome === "order");
        return {
          officer_id: p.id,
          full_name: p.full_name,
          visits: vs.length,
          orders: orders.length,
          order_value: sum(orders, (v) => Number(v.order_value)),
          conversion: vs.length ? round4(orders.length / vs.length) : 0,
        };
      });

  fake.rpc("analytics", (args, ctx) => {
    need(ctx);
    const days = Number(args.p_days);
    if (![7, 30, 90].includes(days)) throw new Error("bad_input");
    const to = today();
    const from = istDateOf(istMidnight(to) - (days - 1) * DAY_MS);
    const start = istMidnight(from);
    const end = istMidnight(to) + DAY_MS;
    const officerIds = new Set(t("profiles").filter((p) => p.role === "officer").map((p) => p.id));
    const daily = Array.from({ length: days }, (_, i) => {
      const date = istDateOf(start + i * DAY_MS);
      const vs = t("visits").filter((v) => officerIds.has(v.officer_id) && istDateOf(Date.parse(String(v.created_at))) === date);
      const orders = vs.filter((v) => v.outcome === "order");
      return { date, visits: vs.length, orders: orders.length, order_value: sum(orders, (v) => Number(v.order_value)) };
    });
    const newShops = t("shops").filter((s) => Date.parse(String(s.created_at)) >= start && Date.parse(String(s.created_at)) < end).length;
    return { from, to, days, per_officer: perOfficer(start, end, null), daily, new_shops: newShops };
  });

  fake.rpc("sales_summary", (args, ctx) => {
    need(ctx);
    const from = String(args.p_from);
    const to = String(args.p_to);
    const officer = typeof args.p_officer === "string" ? args.p_officer : null;
    if (from > to || to > today() || from < "2020-01-01") throw new Error("bad_input");
    const start = istMidnight(from);
    const end = istMidnight(to) + DAY_MS;
    const rows = perOfficer(start, end, officer);
    const visits = sum(rows as unknown as Row[], (r) => Number(r.visits));
    const orders = sum(rows as unknown as Row[], (r) => Number(r.orders));
    const out: Row = {
      from,
      to,
      visits,
      orders,
      order_value: sum(rows as unknown as Row[], (r) => Number(r.order_value)),
      conversion: visits ? round4(orders / visits) : 0,
      new_shops: t("shops").filter((s) => (officer === null || s.created_by === officer) && Date.parse(String(s.created_at)) >= start && Date.parse(String(s.created_at)) < end).length,
    };
    if (officer === null) out.per_officer = rows;
    return out;
  });
}
