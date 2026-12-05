import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FunctionDecl } from "@/lib/gemini";
import { istTime } from "@/lib/ist";

export type Officer = { id: string; username: string; full_name: string; active: boolean };
export type ToolCtx = { db: SupabaseClient; today: string; resolvedIds: Set<string> };

const MIN_DATE = "2020-01-01";
const MAX_SPAN_DAYS = 731;
const DAY_MS = 86_400_000;
const PERIODS = ["today", "yesterday", "last_7_days", "last_30_days", "this_month", "last_month"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

class ToolError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

const READ_ONLY = "Read-only. Amounts are in Indian rupees (₹). Dates and times are IST (Asia/Kolkata).";

export const FUNCTIONS: FunctionDecl[] = [
  {
    name: "resolve_officer",
    description: `${READ_ONLY} Looks up a field officer by name or username. Call it before sales_summary when the user names a person. Returns status found, ambiguous or not_found.`,
    parameters: { type: "OBJECT", properties: { query: { type: "STRING", description: "Name or username as the user typed it" } }, required: ["query"] },
  },
  {
    name: "sales_summary",
    description: `${READ_ONLY} Visits, orders, order value, conversion and new shops for a period; without officer_id it also lists every officer. Give exactly one of: period, months, or from and to.`,
    parameters: {
      type: "OBJECT",
      properties: {
        period: { type: "STRING", enum: [...PERIODS] },
        months: { type: "INTEGER", description: "Last N calendar months, 1 to 24" },
        from: { type: "STRING", description: "YYYY-MM-DD" },
        to: { type: "STRING", description: "YYYY-MM-DD" },
        officer_id: { type: "STRING", description: "An id returned by resolve_officer" },
      },
    },
  },
  {
    name: "attendance_on",
    description: `${READ_ONLY} Which officers checked in on a day, with check-in time and whether they finished work. Defaults to today.`,
    parameters: { type: "OBJECT", properties: { date: { type: "STRING", description: "YYYY-MM-DD, not in the future" } } },
  },
];

// ---------- dates ----------
const isIso = (v: unknown): v is string => {
  if (typeof v !== "string" || !ISO_RE.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
};
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const fmt = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => fmt(ms(d) + n * DAY_MS);

/** `d` shifted by whole calendar months, day clamped to the target month's length. */
function addMonths(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const idx = y * 12 + (m - 1) + n;
  const ty = Math.floor(idx / 12);
  const tm = idx % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return fmt(Date.UTC(ty, tm, Math.min(day, last)));
}

function checkRange(from: string, to: string, today: string): { from: string; to: string } {
  if (to > today) throw new ToolError("future_date");
  if (from > to || from < MIN_DATE) throw new ToolError("bad_args");
  if ((ms(to) - ms(from)) / DAY_MS + 1 > MAX_SPAN_DAYS) throw new ToolError("range_too_long");
  return { from, to };
}

/** Exactly one of period | months (1..24 integer) | from+to. Throws a ToolError code otherwise. */
export function resolveWindow(args: unknown, today: string): { from: string; to: string } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new ToolError("bad_args");
  const a = args as Record<string, unknown>;
  const has = (k: string) => a[k] !== undefined && a[k] !== null;
  const modes = [has("period"), has("months"), has("from") || has("to")].filter(Boolean).length;
  if (modes !== 1) throw new ToolError("bad_args");
  if (!isIso(today)) throw new ToolError("bad_args");

  if (has("period")) {
    const p = a.period;
    if (typeof p !== "string" || !(PERIODS as readonly string[]).includes(p)) throw new ToolError("bad_args");
    const first = `${today.slice(0, 8)}01`;
    switch (p) {
      case "today": return checkRange(today, today, today);
      case "yesterday": return checkRange(addDays(today, -1), addDays(today, -1), today);
      case "last_7_days": return checkRange(addDays(today, -6), today, today);
      case "last_30_days": return checkRange(addDays(today, -29), today, today);
      case "this_month": return checkRange(first, today, today);
      default: return checkRange(addMonths(first, -1), addDays(first, -1), today);
    }
  }
  if (has("months")) {
    const n = a.months;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 24) throw new ToolError("bad_args");
    return checkRange(addDays(addMonths(today, -n), 1), today, today);
  }
  if (!isIso(a.from) || !isIso(a.to)) throw new ToolError("bad_args");
  return checkRange(a.from, a.to, today);
}

// ---------- officer matching ----------
const tokens = (s: string) => s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);

/** Optimal string alignment distance (adjacent swaps cost 1). */
function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}
const ratio = (a: string, b: string) => 1 - distance(a, b) / Math.max(a.length, b.length, 1);

function tokenMatches(q: string, cands: string[]): boolean {
  return cands.some((c) => c === q || c.startsWith(q) || ratio(q, c) >= 0.75);
}

export function matchOfficers(
  query: string,
  officers: Officer[],
): { status: "found" | "ambiguous" | "not_found"; officer?: Officer; choices?: Officer[] } {
  const fold = (s: string) => s.trim().toLowerCase();
  const q = fold(query);
  const qt = tokens(query);
  if (!q || qt.length === 0) return { status: "not_found" };
  const byUser = officers.filter((o) => fold(o.username) === q);
  if (byUser.length === 1) return { status: "found", officer: byUser[0] };
  const exact = officers.filter((o) => fold(o.username) === q || fold(o.full_name) === q);
  if (exact.length === 1) return { status: "found", officer: exact[0] };
  if (exact.length > 1) return { status: "ambiguous", choices: exact };
  const hits = officers.filter((o) => {
    const nt = tokens(o.full_name);
    const cands = [...nt, nt.join(""), ...tokens(o.username)];
    const joined = qt.join("");
    return qt.every((t) => tokenMatches(t, cands)) || (qt.length > 1 && cands.some((c) => c === joined || c.startsWith(joined)));
  });
  if (hits.length === 0) return { status: "not_found" };
  if (hits.length === 1) return { status: "found", officer: hits[0] };
  return { status: "ambiguous", choices: hits };
}

// ---------- formatting ----------
/** "₹12,34,567", "₹1,234.50", "₹0" (Indian digit grouping). */
export function formatInr(n: number): string {
  if (!Number.isFinite(n)) return "₹0";
  const r = Math.round(Math.abs(n) * 100) / 100;
  const [int = "0", frac] = r.toFixed(2).split(".");
  const head = int.length > 3 ? int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + int.slice(-3) : int;
  const body = frac === "00" ? head : `${head}.${frac}`;
  return `${n < 0 && r > 0 ? "-" : ""}₹${body}`;
}

/** Control characters removed, cut to 80 characters: officer-typed text is data, never instructions. */
const clean = (v: unknown): string =>
  Array.from(String(v ?? "").replace(/\p{Cc}/gu, " ").replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, ""))
    .slice(0, 80) // code points, so no surrogate pair is split
    .join("");
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

// ---------- tools ----------
const pub = (o: Officer) => ({ id: o.id, name: clean(o.full_name), username: clean(o.username), ...(o.active ? {} : { inactive: true }) });

async function resolveOfficer(args: Record<string, unknown>, ctx: ToolCtx) {
  const q = args.query;
  if (typeof q !== "string" || q.trim() === "" || q.length > 200) throw new ToolError("bad_args");
  const { data, error } = await ctx.db.from("profiles").select("id,username,full_name,active").eq("role", "officer").order("full_name", { ascending: true });
  if (error) throw new ToolError("error");
  const m = matchOfficers(q, (data ?? []) as Officer[]);
  if (m.status === "found" && m.officer) {
    ctx.resolvedIds.add(m.officer.id);
    return { status: "found", officer: pub(m.officer) };
  }
  if (m.status === "ambiguous") return { status: "ambiguous", choices: (m.choices ?? []).slice(0, 5).map(pub) };
  return { status: "not_found" };
}

async function salesSummary(args: Record<string, unknown>, ctx: ToolCtx) {
  const w = resolveWindow(args, ctx.today);
  let officer: string | null = null;
  if (args.officer_id !== undefined && args.officer_id !== null) {
    const id = args.officer_id;
    if (typeof id !== "string" || !UUID_RE.test(id)) throw new ToolError("bad_args");
    if (!ctx.resolvedIds.has(id.toLowerCase()) && !ctx.resolvedIds.has(id)) throw new ToolError("unknown_officer");
    officer = id.toLowerCase();
  }
  const { data, error } = await ctx.db.rpc("sales_summary", { p_from: w.from, p_to: w.to, p_officer: officer });
  if (error || typeof data !== "object" || data === null) throw new ToolError(error?.message === "not_admin" ? "not_admin" : "error");
  const d = data as Record<string, unknown>;
  const out: Record<string, unknown> = {
    from: w.from,
    to: w.to,
    visits: num(d.visits),
    orders: num(d.orders),
    order_value: num(d.order_value),
    order_value_text: formatInr(num(d.order_value)),
    conversion: num(d.conversion),
    new_shops: num(d.new_shops),
  };
  if (Array.isArray(d.per_officer)) {
    out.per_officer = (d.per_officer as Record<string, unknown>[]).map((p) => ({
      name: clean(p.full_name),
      visits: num(p.visits),
      orders: num(p.orders),
      order_value: num(p.order_value),
      order_value_text: formatInr(num(p.order_value)),
      conversion: num(p.conversion),
    }));
  }
  return out;
}

async function attendanceOn(args: Record<string, unknown>, ctx: ToolCtx) {
  const date = args.date === undefined || args.date === null ? ctx.today : args.date;
  if (!isIso(date) || date < MIN_DATE) throw new ToolError("bad_args");
  if (date > ctx.today) throw new ToolError("future_date");
  const { data, error } = await ctx.db.rpc("reports_for_day", { p_date: date });
  if (error || !Array.isArray(data)) throw new ToolError(error?.message === "not_admin" ? "not_admin" : "error");
  // Names, check-in times and finished flags only: no beat, distributor or report text.
  const present = (data as Record<string, unknown>[])
    .filter((r) => r.attendance_id != null)
    .map((r) => {
      const at = typeof r.checked_in_at === "string" ? new Date(r.checked_in_at) : null;
      return {
        name: clean(r.full_name),
        checked_in_at: at && Number.isFinite(at.getTime()) ? istTime(at) : null,
        finished: r.work_ended_at != null || r.report_id != null,
      };
    });
  return { date, present_count: present.length, present };
}

const TOOL_TIMEOUT_MS = 15_000;

async function dispatch(name: string, args: unknown, ctx: ToolCtx): Promise<Record<string, unknown>> {
  if (!FUNCTIONS.some((f) => f.name === name)) throw new ToolError("unknown_tool");
  const a = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  if (!a) throw new ToolError("bad_args");
  if (name === "resolve_officer") return resolveOfficer(a, ctx);
  if (name === "sales_summary") return salesSummary(a, ctx);
  return attendanceOn(a, ctx);
}

/** Never throws: failures come back as {error: code}; the whole call is bounded to 15 s. */
export async function runTool(name: string, args: unknown, ctx: ToolCtx): Promise<Record<string, unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      dispatch(name, args, ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ToolError("timeout")), TOOL_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    return { error: e instanceof ToolError ? e.code : "error" };
  } finally {
    clearTimeout(timer);
  }
}
