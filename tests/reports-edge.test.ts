// T3.5b edge cases: the date param (IST midnight, impossible dates, arrays), all five statuses, partial / null /
// huge summary values with en-IN grouping, joint-working display, HTML escaping in the table, the openReport
// Server Action (ids, errors, one RPC per open, unauthenticated), the unread badge (0, yesterday vs the day before,
// RPC errors, singular/plural) and the print block in globals.css. Companion to tests/reports.test.ts.
// Only next/*, server-only, lib/auth and the server client factory are mocked; data goes through the fake Supabase.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { stripPrint } from "./strip-print";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn(), assertSameOrigin: vi.fn() })); // the Origin refusal itself is covered by e2e/reports-edge.spec.ts
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));
// The panel imports the action; the real one is loaded with importActual below.
vi.mock("@/app/(admin)/reports/actions", () => ({ openReport: vi.fn() }));

const { isReportId, loadReports, panelFrom, parseDate, unreadCount, inr, STATUS_LABEL } = await import("@/lib/reports");
const { requireAdmin } = await import("@/lib/auth");
const { createSupabase } = await import("@/lib/supabase/server");
const { openReport } = await vi.importActual<typeof import("@/app/(admin)/reports/actions")>("@/app/(admin)/reports/actions");
const { ReportPanel } = await import("@/app/(admin)/reports/report-panel");
const { UnreadBadge } = await import("@/components/unread-badge");

const REPORT = "00000000-0000-4000-8000-0000000c0101";
const OFFICER = "00000000-0000-4000-8000-000000000b01";
const nb = (s: string) => s.replace(/[\s  ]/g, "");

const fullSummary = {
  beat: "Mylapore – Luz Corner", distributor_name: "Sri Venkateswara Agencies, Chennai", joint_working: false, joint_role: null, joint_name: null,
  visits: 3, orders: 2, order_value: 23500, km: 8.2, visit_list: [],
};
const row = (extra: Record<string, unknown> = {}) => ({
  officer_id: OFFICER, username: "meena.r", full_name: "Meenakshi Raghavan", hq: "Chennai", attendance_id: "a1",
  checked_in_at: "2026-12-03T03:30:00Z", work_started_at: "2026-12-03T03:35:00Z", work_ended_at: "2026-12-03T11:00:00Z",
  report_id: REPORT, sent_via: "finish", sent_at: "2026-12-03T11:00:00Z", read_at: null, summary: fullSummary, status: "sent", ...extra,
});

async function client(handler: (args: Record<string, unknown>) => unknown) {
  const fake = createFake({ anonKey: "k" });
  fake.rpc("reports_for_day", (args) => handler(args));
  const db = createClient("http://127.0.0.1:54329", "k", { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  const u = fake.addUser({ email: "revathi.admin@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  return db;
}
const rowsOf = async (rows: unknown[]) => loadReports(await client(() => rows), "2026-12-03");

// ------------------------------------------------------------------------------------------------ date param
describe("parseDate edges", () => {
  const LAST = new Date("2026-12-03T18:29:59.999Z"); // 23:59:59.999 IST on 3 Dec
  const MIDNIGHT = new Date("2026-12-03T18:30:00Z"); // 00:00 IST on 4 Dec

  it("today flips at IST midnight, not UTC midnight", () => {
    expect(parseDate(undefined, LAST)).toBe("2026-12-03");
    expect(parseDate(undefined, MIDNIGHT)).toBe("2026-12-04");
    expect(parseDate(undefined, new Date("2026-12-03T23:59:00Z"))).toBe("2026-12-04"); // 05:29 IST
  });
  it("the next IST day is future at 23:59 and allowed at 00:00; yesterday always allowed", () => {
    expect(parseDate("2026-12-04", LAST)).toBe("2026-12-03");
    expect(parseDate("2026-12-04", MIDNIGHT)).toBe("2026-12-04");
    expect(parseDate("2026-12-02", LAST)).toBe("2026-12-02");
    expect(parseDate("2026-12-03", MIDNIGHT)).toBe("2026-12-03");
  });
  it("far-future and impossible dates fall back to today", () => {
    for (const v of ["2999-01-01", "2026-12-31", "2026-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-32", "9999-99-99"])
      expect(parseDate(v, LAST), v).toBe("2026-12-03");
  });
  it("leap day on a leap year is kept", () => {
    expect(parseDate("2024-02-29", LAST)).toBe("2024-02-29");
  });
  it("non-ISO shapes fall back to today", () => {
    for (const v of [" 2026-12-01", "2026-12-01 ", "2026-12-01T00:00", "2026-1-01", "+02026-12-01", "01-12-2026", "2026/12/01", "２０２６-１２-０１", "2026-12-01\n", "%32026-12-01"])
      expect(parseDate(v, LAST), JSON.stringify(v)).toBe("2026-12-03");
  });
  it("arrays: the first value decides; empty array or a bad first value → today", () => {
    expect(parseDate([], LAST)).toBe("2026-12-03");
    expect(parseDate(["2026-11-01", "2026-11-02"], LAST)).toBe("2026-11-01");
    expect(parseDate(["junk", "2026-11-02"], LAST)).toBe("2026-12-03");
    expect(parseDate(["2999-01-01", "2026-11-02"], LAST)).toBe("2026-12-03");
  });
});

// ------------------------------------------------------------------------------------------------ rows
describe("loadReports edges", () => {
  it("maps all five statuses to their labels", async () => {
    const statuses = ["auto_sent", "sent", "not_checked_in", "working", "checked_in"] as const;
    const rows = await rowsOf(statuses.map((status, i) => row({ officer_id: `o${i}`, status })));
    expect(rows.map((r) => [r.status, r.statusLabel])).toEqual([
      ["auto_sent", "Auto-sent"], ["sent", "Sent"], ["not_checked_in", "Not checked in"], ["working", "Working"], ["checked_in", "Checked in"],
    ]);
    expect(Object.keys(STATUS_LABEL).sort()).toEqual([...statuses].sort());
  });
  it("an unknown status is a bad response, not a blank pill", async () => {
    await expect(rowsOf([row({ status: "deleted" })])).rejects.toThrow("bad_response");
  });
  it("unread only when there is a report and read_at is null", async () => {
    const rows = await rowsOf([row(), row({ read_at: "2026-12-03T12:00:00Z" }), row({ report_id: null, summary: null, status: "working" })]);
    expect(rows.map((r) => r.unread)).toEqual([true, false, false]);
  });
  it("empty summary object: every summary column is a dash, joint working is No", async () => {
    const [r] = await rowsOf([row({ summary: {} })]);
    expect(r).toMatchObject({ beat: "—", distributor: "—", joint: "No", visits: "—", orders: "—", value: "—", km: "—" });
  });
  it("partial summary: present keys shown, missing ones dashed", async () => {
    const [r] = await rowsOf([row({ summary: { beat: "Gandhipuram", visits: 4 } })]);
    expect(r).toMatchObject({ beat: "Gandhipuram", distributor: "—", visits: "4", orders: "—", value: "—", km: "—" });
  });
  it("null order value and null counts are dashes", async () => {
    const [r] = await rowsOf([row({ summary: { ...fullSummary, order_value: null, orders: null, visits: null, km: null } })]);
    expect(r).toMatchObject({ value: "—", orders: "—", visits: "—", km: "—" });
  });
  it("zero is a real value: 0 visits shows 0, so 0 order value should show ₹0 and 0 km 0 km", async () => {
    const [r] = await rowsOf([row({ summary: { ...fullSummary, visits: 0, orders: 0, order_value: 0, km: 0 } })]);
    expect(r!.visits).toBe("0");
    expect(r!.orders).toBe("0");
    expect(r!.value).toBe("₹0");
    expect(r!.km).toBe("0 km");
  });
  it("huge and fractional values use en-IN grouping; numeric strings are coerced", async () => {
    const rows = await rowsOf([
      row({ summary: { ...fullSummary, order_value: 123456789012 } }),
      row({ summary: { ...fullSummary, order_value: 1234567.5 } }),
      row({ summary: { ...fullSummary, order_value: "99999", visits: "12" } }),
      row({ summary: { ...fullSummary, order_value: 100000 } }),
      row({ summary: { ...fullSummary, order_value: 99999 } }),
    ]);
    expect(rows.map((r) => r.value)).toEqual(["₹1,23,45,67,89,012", "₹12,34,567.50", "₹99,999", "₹1,00,000", "₹99,999"]);
    expect(rows[2]!.visits).toBe("12");
  });
  it("inr: null/undefined dash, en-IN grouping at the lakh and crore boundaries", () => {
    expect(inr(null)).toBe("—");
    expect(inr(undefined)).toBe("—");
    expect(inr(0)).toBe("₹0");
    expect(inr(99_999)).toBe("₹99,999");
    expect(inr(1_00_000)).toBe("₹1,00,000");
    expect(inr(99_99_999)).toBe("₹99,99,999");
    expect(inr(1_00_00_000)).toBe("₹1,00,00,000");
  });
  it("joint-working display: role and name, either alone, none, false, null", async () => {
    const j = (s: Record<string, unknown>) => ({ ...fullSummary, ...s });
    const rows = await rowsOf([
      row({ summary: j({ joint_working: true, joint_role: "ASM", joint_name: "Venkatesh Iyer" }) }),
      row({ summary: j({ joint_working: true, joint_role: null, joint_name: "Venkatesh Iyer" }) }),
      row({ summary: j({ joint_working: true, joint_role: "ASM", joint_name: null }) }),
      row({ summary: j({ joint_working: true, joint_role: null, joint_name: null }) }),
      row({ summary: j({ joint_working: true, joint_role: "", joint_name: "" }) }),
      row({ summary: j({ joint_working: false, joint_role: "ASM", joint_name: "Venkatesh Iyer" }) }),
      row({ summary: j({ joint_working: null }) }),
      row({ summary: null, report_id: null, status: "not_checked_in" }),
    ]);
    expect(rows.map((r) => r.joint)).toEqual(["Yes · ASM Venkatesh Iyer", "Yes · Venkatesh Iyer", "Yes · ASM", "Yes", "Yes", "No", "No", "—"]);
  });
  it("a non-numeric count anywhere is a bad response (whole list unavailable)", async () => {
    await expect(rowsOf([row(), row({ summary: { ...fullSummary, visits: "lots" } })])).rejects.toThrow("bad_response");
  });
  it("null RPC data and a non-array are bad responses; [] is an empty list", async () => {
    await expect(rowsOf(null as unknown as unknown[])).rejects.toThrow("bad_response");
    await expect(loadReports(await client(() => ({ rows: [] })), "2026-12-03")).rejects.toThrow("bad_response");
    expect(await rowsOf([])).toEqual([]);
  });
  it("HTML in names stays as data (escaping is React's job; see the render test)", async () => {
    const [r] = await rowsOf([row({ full_name: "<script>window.__x=1</script>", summary: { ...fullSummary, beat: "<img src=x onerror=alert(1)>" } })]);
    expect(r).toMatchObject({ officer: "<script>window.__x=1</script>", beat: "<img src=x onerror=alert(1)>" });
  });
});

// ------------------------------------------------------------------------------------------------ panel jsonb
describe("panelFrom edges", () => {
  it("missing summary → dashes and no visits; partial visit rows", () => {
    expect(panelFrom({ officer_id: OFFICER, work_date: "2026-12-03", summary: null })).toEqual({
      officerId: OFFICER, date: "2026-12-03", totals: { visits: "—", orders: "—", value: "—", km: "—" }, visits: [],
    });
    const p = panelFrom({
      officer_id: OFFICER, work_date: "2026-12-03",
      summary: { visit_list: [{ at: "2026-12-03T18:29:00Z", shop_name: "Saravana Stores", outcome: "order", order_value: null }, { at: "2026-12-03T18:30:00Z", shop_name: "<b>Anjali</b> Provisions", outcome: "weird" }] },
    });
    expect(p?.visits).toEqual([
      { time: "23:59", shop: "Saravana Stores", shopkeeper: "—", outcome: "Order", value: "—" },
      { time: "00:00", shop: "<b>Anjali</b> Provisions", shopkeeper: "—", outcome: "Not converted", value: "—" },
    ]);
  });
  it("a visit row without shop_name is not a report", () => {
    expect(panelFrom({ officer_id: OFFICER, work_date: "2026-12-03", summary: { visit_list: [{ at: "x", outcome: "order" }] } })).toBeNull();
  });
  it("rejects arrays, strings and missing work_date", () => {
    for (const v of [[], "x", 1, { officer_id: OFFICER, summary: null }, undefined]) expect(panelFrom(v)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------ openReport
type Rpc = ReturnType<typeof vi.fn>;
function dbWith(rpc: Rpc) {
  vi.mocked(createSupabase).mockResolvedValue({ rpc } as unknown as SupabaseClient);
}
const REPORT_JSON = { id: REPORT, officer_id: OFFICER, work_date: "2026-12-03", read_at: null, summary: fullSummary };

describe("openReport (Server Action)", () => {
  beforeEach(() => {
    vi.mocked(requireAdmin).mockReset().mockResolvedValue({} as never);
    vi.mocked(createSupabase).mockReset();
  });

  it("non-UUID ids are refused before any RPC", async () => {
    const rpc = vi.fn();
    dbWith(rpc);
    for (const id of ["", "abc", `${REPORT} `, ` ${REPORT}`, `${REPORT}x`, `${REPORT}' or '1'='1`, "../../x", REPORT.replace(/-/g, ""), null, undefined, 42, {}] as unknown[]) {
      expect(await openReport(id as string), String(id)).toEqual({ ok: false, error: "That report id is not valid." });
    }
    expect(rpc).not.toHaveBeenCalled();
  });
  it("an uppercase UUID is accepted and lowercased", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: REPORT_JSON, error: null });
    dbWith(rpc);
    expect((await openReport(REPORT.toUpperCase())).ok).toBe(true);
    expect(rpc).toHaveBeenCalledWith("mark_report_read", { p_id: REPORT });
  });
  it("one open = exactly one mark_report_read call", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: REPORT_JSON, error: null });
    dbWith(rpc);
    const r = await openReport(REPORT);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: true, panel: { officerId: OFFICER, date: "2026-12-03", totals: { visits: "3", value: "₹23,500" } } });
  });
  it("already read: still ok (the RPC keeps the first read_at)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { ...REPORT_JSON, read_at: "2026-12-03T12:00:00Z" }, error: null });
    dbWith(rpc);
    expect((await openReport(REPORT)).ok).toBe(true);
  });
  it("two concurrent opens (double click / two tabs) both succeed, one RPC each", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: REPORT_JSON, error: null });
    dbWith(rpc);
    const [a, b] = await Promise.all([openReport(REPORT), openReport(REPORT)]);
    expect(a.ok && b.ok).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
  it("unknown id → 'no longer exists'; any other error → generic, no leak", async () => {
    dbWith(vi.fn().mockResolvedValue({ data: null, error: { message: "not_found" } }));
    expect(await openReport(REPORT)).toEqual({ ok: false, error: "That report no longer exists." });
    dbWith(vi.fn().mockResolvedValue({ data: null, error: { message: 'relation "daily_reports" permission denied' } }));
    const r = await openReport(REPORT);
    expect(r).toEqual({ ok: false, error: "Could not open the report. Please try again." });
    expect(JSON.stringify(r)).not.toMatch(/relation|permission/);
    dbWith(vi.fn().mockResolvedValue({ data: null, error: { message: "not_admin" } }));
    expect((await openReport(REPORT)).ok).toBe(false);
  });
  it("a malformed RPC payload → generic error", async () => {
    for (const data of [null, {}, { officer_id: OFFICER }, []]) {
      dbWith(vi.fn().mockResolvedValue({ data, error: null }));
      expect(await openReport(REPORT)).toEqual({ ok: false, error: "Could not open the report. Please try again." });
    }
  });
  it("anonymous / officer / deactivated (requireAdmin redirects): no RPC call", async () => {
    const rpc = vi.fn();
    dbWith(rpc);
    for (const url of ["/login", "/login?e=role", "/login?e=inactive"]) {
      vi.mocked(requireAdmin).mockRejectedValueOnce(Object.assign(new Error("NEXT_REDIRECT"), { url }));
      await expect(openReport(REPORT)).rejects.toMatchObject({ url });
    }
    expect(rpc).not.toHaveBeenCalled();
  });
  it("isReportId: uppercase ok, nil UUID ok, wrong group lengths refused", () => {
    expect(isReportId(REPORT.toUpperCase())).toBe(true);
    expect(isReportId("00000000-0000-0000-0000-000000000000")).toBe(true);
    for (const v of ["0000000-0000-4000-8000-0000000c0101", "00000000-0000-4000-8000-0000000c01010", "g0000000-0000-4000-8000-0000000c0101"]) expect(isReportId(v), v).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ table render
describe("ReportPanel render", () => {
  const html = (rows: Awaited<ReturnType<typeof rowsOf>>) => renderToStaticMarkup(createElement(ReportPanel, { rows, date: "2026-12-03" }));

  it("unread rows are bold with an sr-only marker; read and no-report rows are not; no-report rows have no button", async () => {
    const rows = await rowsOf([
      row({ full_name: "Arun Prakash" }),
      row({ full_name: "Bhavani Shankar", report_id: "00000000-0000-4000-8000-0000000c0102", read_at: "2026-12-03T12:00:00Z" }),
      row({ full_name: "Chitra Devi", report_id: null, summary: null, status: "checked_in" }),
    ]);
    const out = html(rows);
    expect(out.match(/data-unread="true"/g)?.length).toBe(1);
    expect(out).toMatch(/class="font-bold" data-unread="true"><button[^>]*>Arun Prakash<span class="sr-only"> \(unread\)<\/span>/);
    expect(out).toMatch(/<span><button[^>]*>Bhavani Shankar<\/button><\/span>/);
    expect(out).toMatch(/<span>Chitra Devi<\/span>/);
    expect(out.match(/<button/g)?.length).toBe(2);
    expect(out).toContain("Checked in");
  });
  it("every status label appears, unread ones bold", async () => {
    const rows = await rowsOf(["auto_sent", "sent", "not_checked_in", "working", "checked_in"].map((status, i) => row({ officer_id: `o${i}`, status, report_id: status.endsWith("sent") ? `00000000-0000-4000-8000-0000000c010${i}` : null })));
    const out = html(rows);
    for (const l of ["Auto-sent", "Sent", "Not checked in", "Working", "Checked in"]) expect(out).toContain(`>${l}<`);
    expect(out).toContain('<span class="font-bold">Auto-sent</span>');
    expect(out).toContain('<span class="font-bold">Sent</span>');
    expect(out).toContain("<span>Working</span>");
  });
  it("HTML/script in officer, HQ, beat and distributor names is escaped", async () => {
    const rows = await rowsOf([
      row({ full_name: "<script>window.__x=1</script>Kavya", hq: '"><img src=x onerror=alert(1)>', summary: { ...fullSummary, beat: "<b>Velachery</b>", distributor_name: "Sri <svg onload=alert(1)> Traders" } }),
    ]);
    const out = html(rows);
    expect(out).not.toMatch(/<script|<img|<svg|<b>Velachery/);
    expect(out).toContain("&lt;script&gt;window.__x=1&lt;/script&gt;Kavya");
    expect(out).toContain("&lt;b&gt;Velachery&lt;/b&gt;");
  });
  it("no style attributes, no Email to me, empty list message", async () => {
    const out = html(await rowsOf([row()]));
    expect(out).not.toMatch(/\sstyle=/);
    expect(out).not.toMatch(/Email to me/i);
    expect(html([])).toContain("No active officers.");
  });
});

// ------------------------------------------------------------------------------------------------ badge
describe("unread badge", () => {
  const byDate = (m: Record<string, unknown[] | "error">) => async () =>
    client((a) => {
      const v = m[String(a.p_date)];
      if (v === "error") throw new Error("boom");
      return v ?? [];
    });
  const unread = (n: number) => Array.from({ length: n }, (_, i) => row({ officer_id: `u${i}`, report_id: `00000000-0000-4000-8000-0000000d000${i}` }));
  const read = (n: number) => Array.from({ length: n }, (_, i) => row({ officer_id: `r${i}`, read_at: "2026-12-01T00:00:00Z" }));

  it("today + yesterday count; the day before does not (23:59 IST)", async () => {
    const db = await byDate({ "2026-12-03": unread(1), "2026-12-02": [...unread(2), ...read(3)], "2026-12-01": unread(4) })();
    expect(await unreadCount(db, new Date("2026-12-03T18:29:59Z"))).toBe(3);
  });
  it("at 00:00 IST the window moves: yesterday is the 3rd, the 2nd drops out", async () => {
    const db = await byDate({ "2026-12-04": [], "2026-12-03": unread(1), "2026-12-02": unread(2) })();
    expect(await unreadCount(db, new Date("2026-12-03T18:30:00Z"))).toBe(1);
  });
  it("an error on either day → 0", async () => {
    for (const m of [{ "2026-12-03": "error" as const, "2026-12-02": unread(2) }, { "2026-12-03": unread(2), "2026-12-02": "error" as const }])
      expect(await unreadCount(await byDate(m)(), new Date("2026-12-03T10:00:00Z"))).toBe(0);
  });
  it("renders nothing at 0 and on RPC error; a number with singular/plural sr-only text otherwise", async () => {
    const render = async (rows: unknown[] | "error") => {
      const db = await client(() => {
        if (rows === "error") throw new Error("boom");
        return rows;
      });
      vi.mocked(createSupabase).mockResolvedValue(db);
      const el = await UnreadBadge();
      return el ? renderToStaticMarkup(el) : null;
    };
    expect(await render([])).toBeNull();
    expect(await render(read(5))).toBeNull();
    expect(await render("error")).toBeNull();
    expect(await render(unread(1))).toMatch(/^<span[^>]*>2<span class="sr-only"> unread reports<\/span><\/span>$/); // 1 per day x 2 days
    vi.mocked(createSupabase).mockRejectedValueOnce(new Error("cookies unavailable"));
    await expect(UnreadBadge()).rejects.toThrow(); // createSupabase itself is outside the catch
  });
  it("singular text for exactly one unread", async () => {
    let call = 0;
    const db = await client(() => (call++ === 0 ? unread(1) : []));
    vi.mocked(createSupabase).mockResolvedValue(db);
    const el = await UnreadBadge();
    expect(renderToStaticMarkup(el!)).toContain(">1<span class=\"sr-only\"> unread report</span>");
  });
});

// ------------------------------------------------------------------------------------------------ print CSS
describe("print CSS", () => {
  const css = readFileSync(resolve(__dirname, "../app/globals.css"), "utf8").replace(/\r\n/g, "\n");
  const layout = readFileSync(resolve(__dirname, "../app/(admin)/layout.tsx"), "utf8");
  const nav = readFileSync(resolve(__dirname, "../app/(admin)/admin-nav.tsx"), "utf8");
  const block = css.slice(css.indexOf("@media print"));

  it("hides the sidebar, the admin nav and .no-print, and the selectors match the real markup", () => {
    expect(block).toMatch(/aside\[aria-label="Sidebar"\]/);
    expect(block).toMatch(/nav\[aria-label="Admin"\]/);
    expect(block).toMatch(/\.no-print/);
    expect(block).toMatch(/display:\s*none\s*!important/);
    expect(layout).toContain('aside aria-label="Sidebar"');
    expect(layout).toContain('data-slot="sidebar-shell"');
    expect(nav).toContain('aria-label="Admin"');
  });
  it("there is exactly one @media print block and stripPrint removes all of it", () => {
    expect(css.match(/@media print/g)?.length).toBe(1);
    expect(stripPrint(css)).not.toContain("@media print");
    expect(stripPrint(css)).not.toContain("12pt");
  });
  it("stripPrint (trailing block only, as documented): no trailing newline, unbalanced braces left alone", () => {
    expect(stripPrint("a{}\n@media print { x { y: z; } }")).toBe("a{}");
    expect(stripPrint("a{}\n@media print { x { y: z; }")).toBe("a{}\n@media print { x { y: z; }");
    expect(stripPrint("@media print { x {} }\n")).toBe("@media print { x {} }\n"); // only after a newline
  });
});
