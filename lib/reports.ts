import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { istDate, istTime, istToday } from "@/lib/ist";
import { formatInr } from "@/lib/money";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

export const STATUS_LABEL = {
  auto_sent: "Auto-sent",
  sent: "Sent",
  working: "Working",
  checked_in: "Checked in",
  not_checked_in: "Not checked in",
} as const;
type Status = keyof typeof STATUS_LABEL;

export const isReportId = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

/** ISO date, at most today (IST); anything else falls back to today. */
export function parseDate(v: string | string[] | undefined, now: Date = new Date()): string {
  const today = istToday(now);
  const s = Array.isArray(v) ? v[0] : v;
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return today;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s && s <= today ? s : today;
}

const num = z.union([z.null(), z.coerce.number()]);
const summarySchema = z
  .object({
    beat: z.string().nullable().optional(),
    distributor_name: z.string().nullable().optional(),
    joint_working: z.boolean().nullable().optional(),
    joint_role: z.string().nullable().optional(),
    joint_name: z.string().nullable().optional(),
    visits: num.optional(),
    orders: num.optional(),
    order_value: num.optional(),
    km: num.optional(),
    visit_list: z
      .array(
        z.object({
          at: z.string(),
          shop_name: z.string(),
          shopkeeper_name: z.string().nullable().optional(),
          outcome: z.string(),
          order_value: num.optional(),
        }),
      )
      .optional(),
  })
  .nullable();
export type Summary = z.infer<typeof summarySchema>;

const rowSchema = z.object({
  officer_id: z.string(),
  full_name: z.string(),
  hq: z.string().nullable(),
  checked_in_at: z.string().nullable(),
  work_ended_at: z.string().nullable(),
  report_id: z.string().nullable(),
  read_at: z.string().nullable(),
  summary: summarySchema,
  status: z.enum(["auto_sent", "sent", "not_checked_in", "working", "checked_in"]),
});

export type ReportRow = {
  officerId: string;
  officer: string;
  hq: string;
  beat: string;
  distributor: string;
  joint: string;
  checkIn: string;
  finished: string;
  visits: string;
  orders: string;
  value: string;
  km: string;
  status: Status;
  statusLabel: string;
  reportId: string | null;
  unread: boolean;
};

const time = (iso: string | null) => (iso ? istTime(new Date(iso)) : "—");
export const inr = (n: number | null | undefined) => (n == null ? "—" : formatInr(n));
/** 0 is real data; only null/undefined is "—". */
const km = (n: number | null | undefined) => (n == null ? "—" : `${n} km`);
const count = (n: number | null | undefined) => (n == null ? "—" : String(n));
const joint = (s: Summary) => (s?.joint_working ? ["Yes", [s.joint_role, s.joint_name].filter(Boolean).join(" ")].filter(Boolean).join(" · ") : s ? "No" : "—");

export async function loadReports(db: SupabaseClient, date: string): Promise<ReportRow[]> {
  const { data, error } = await db.rpc("reports_for_day", { p_date: date });
  if (error) throw new Error("bad_response");
  const r = z.array(rowSchema).safeParse(data);
  if (!r.success) throw new Error("bad_response");
  return r.data.map((x) => ({
    officerId: x.officer_id,
    officer: x.full_name,
    hq: x.hq ?? "—",
    beat: x.summary?.beat || "—",
    distributor: x.summary?.distributor_name || "—",
    joint: joint(x.summary),
    checkIn: time(x.checked_in_at),
    finished: time(x.work_ended_at),
    visits: count(x.summary?.visits),
    orders: count(x.summary?.orders),
    value: inr(x.summary?.order_value),
    km: km(x.summary?.km),
    status: x.status,
    statusLabel: STATUS_LABEL[x.status],
    reportId: x.report_id,
    unread: x.report_id != null && x.read_at == null,
  }));
}

/** Unread reports for today and yesterday (IST). Any failure counts as 0. */
export async function unreadCount(db: SupabaseClient, now: Date = new Date()): Promise<number> {
  const days = [istToday(now), istDate(new Date(now.getTime() - DAY_MS))];
  const results = await Promise.all(days.map((d) => loadReports(db, d).catch(() => null)));
  if (results.some((r) => r === null)) return 0;
  return results.reduce((n, rows) => n + rows!.filter((r) => r.unread).length, 0);
}

export type PanelData = {
  officerId: string;
  date: string;
  totals: { visits: string; orders: string; value: string; km: string };
  visits: { time: string; shop: string; shopkeeper: string; outcome: string; value: string }[];
};

const reportJson = z.object({ officer_id: z.string(), work_date: z.string(), summary: summarySchema });

/** The jsonb returned by mark_report_read to panel data; null when it is not a report. */
export function panelFrom(data: unknown): PanelData | null {
  const r = reportJson.safeParse(data);
  if (!r.success) return null;
  const s = r.data.summary;
  return {
    officerId: r.data.officer_id,
    date: r.data.work_date,
    totals: { visits: count(s?.visits), orders: count(s?.orders), value: inr(s?.order_value), km: km(s?.km) },
    visits: (s?.visit_list ?? []).map((v) => ({
      time: time(v.at),
      shop: v.shop_name,
      shopkeeper: v.shopkeeper_name ?? "—",
      outcome: v.outcome === "order" ? "Order" : "Not converted",
      value: v.outcome === "order" ? inr(v.order_value) : "—",
    })),
  };
}
