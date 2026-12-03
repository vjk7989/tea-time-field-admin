// T3.5b: daily reports data (lib/reports.ts) against the fake Supabase, plus the print-block skip used by the parity tests.
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { stripPrint } from "./strip-print";
import { isReportId, loadReports, panelFrom, parseDate, unreadCount } from "@/lib/reports";

const NOW = new Date("2026-12-03T10:00:00Z"); // 15:30 IST on 2026-12-03
const REPORT = "00000000-0000-4000-8000-0000000c0001";
const OFFICER = "00000000-0000-4000-8000-000000000a02";

const summary = {
  beat: "T. Nagar – Pondy Bazaar", distributor_name: "Sri Balaji Agencies, Chennai", joint_working: true, joint_role: "TSM", joint_name: "Ramesh Iyer",
  visits: 2, orders: 1, order_value: 145000, km: 12.4,
  visit_list: [
    { at: "2026-12-03T04:00:00Z", shop_name: "Sri Murugan Stores, T. Nagar", shopkeeper_name: "Murugan", outcome: "order", order_value: 145000 },
    { at: "2026-12-03T05:30:00Z", shop_name: "Ananda Bhavan Provisions, Madurai", shopkeeper_name: null, outcome: "not_converted", order_value: null },
  ],
};
const row = (extra: Record<string, unknown> = {}) => ({
  officer_id: OFFICER, username: "karthik.s", full_name: "Karthik Subramanian", hq: "Chennai", attendance_id: "a1",
  checked_in_at: "2026-12-03T03:30:00Z", work_started_at: "2026-12-03T03:30:00Z", work_ended_at: "2026-12-03T11:00:00Z",
  report_id: REPORT, sent_via: "finish", sent_at: "2026-12-03T11:00:00Z", read_at: null, summary, status: "sent", ...extra,
});

async function setup(handler: (args: Record<string, unknown>) => unknown) {
  const fake = createFake({ anonKey: "k" });
  fake.rpc("reports_for_day", (args) => handler(args));
  const db = createClient("http://127.0.0.1:54329", "k", { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  const u = fake.addUser({ email: "asha@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  return { fake, db };
}

describe("parseDate", () => {
  it("defaults to today and falls back on junk or future dates", () => {
    expect(parseDate(undefined, NOW)).toBe("2026-12-03");
    for (const v of ["2026-12-04", "2026-02-30", "x", "", "../../x", ["junk"]]) expect(parseDate(v, NOW)).toBe("2026-12-03");
  });
  it("keeps today and past dates, first of repeats, and uses the IST day", () => {
    expect(parseDate("2026-12-03", NOW)).toBe("2026-12-03");
    expect(parseDate(["2026-11-20", "x"], NOW)).toBe("2026-11-20");
    expect(parseDate("2026-12-04", new Date("2026-12-03T19:00:00Z"))).toBe("2026-12-04");
  });
});

describe("loadReports", () => {
  it("maps rows, status labels and the unread flag", async () => {
    const { db } = await setup(() => [
      row(),
      row({ officer_id: "o2", full_name: "Lakshmi Priya", report_id: "r2", sent_via: "auto", read_at: "2026-12-03T12:00:00Z", status: "auto_sent" }),
      row({ officer_id: "o3", full_name: "Senthil Kumar", report_id: null, summary: null, work_ended_at: null, status: "working" }),
      row({ officer_id: "o4", full_name: "Divya Bharathi", report_id: null, summary: null, attendance_id: null, checked_in_at: null, work_ended_at: null, status: "not_checked_in" }),
    ]);
    const rows = await loadReports(db, "2026-12-03");
    expect(rows.map((r) => [r.officer, r.statusLabel, r.unread])).toEqual([
      ["Karthik Subramanian", "Sent", true],
      ["Lakshmi Priya", "Auto-sent", false],
      ["Senthil Kumar", "Working", false],
      ["Divya Bharathi", "Not checked in", false],
    ]);
    expect(rows[0]).toMatchObject({ beat: "T. Nagar – Pondy Bazaar", distributor: "Sri Balaji Agencies, Chennai", joint: "Yes · TSM Ramesh Iyer", checkIn: "09:00", finished: "16:30", visits: "2", orders: "1", value: "₹1,45,000", km: "12.4 km" });
    expect(rows[3]).toMatchObject({ beat: "—", checkIn: "—", finished: "—", visits: "—", value: "—", km: "—", joint: "—" });
  });
  it("passes the date to the RPC and throws bad_response on an RPC error or malformed rows", async () => {
    const seen: unknown[] = [];
    const ok = await setup((a) => (seen.push(a.p_date), []));
    expect(await loadReports(ok.db, "2026-12-02")).toEqual([]);
    expect(seen).toEqual(["2026-12-02"]);
    const bad = await setup(() => [{ nonsense: true }]);
    await expect(loadReports(bad.db, "2026-12-03")).rejects.toThrow("bad_response");
    const err = await setup(() => {
      throw new Error("not_admin");
    });
    await expect(loadReports(err.db, "2026-12-03")).rejects.toThrow("bad_response");
  });
});

describe("unreadCount", () => {
  it("sums unread reports for today and yesterday (IST)", async () => {
    const dates: unknown[] = [];
    const { db } = await setup((a) => (dates.push(a.p_date), [row(), row({ report_id: "r2", read_at: "x" }), row({ report_id: null, status: "working" })]));
    expect(await unreadCount(db, NOW)).toBe(2);
    expect(dates).toEqual(["2026-12-03", "2026-12-02"]);
  });
  it("is 0 when the RPC fails, so the badge renders nothing", async () => {
    const { db } = await setup(() => {
      throw new Error("boom");
    });
    expect(await unreadCount(db, NOW)).toBe(0);
  });
});

describe("panelFrom and isReportId", () => {
  it("builds totals and the visit list from the report jsonb", () => {
    const p = panelFrom({ id: REPORT, officer_id: OFFICER, work_date: "2026-12-03", summary });
    expect(p?.totals).toEqual({ visits: "2", orders: "1", value: "₹1,45,000", km: "12.4 km" });
    expect(p?.visits.map((v) => [v.time, v.shop, v.shopkeeper, v.outcome, v.value])).toEqual([
      ["09:30", "Sri Murugan Stores, T. Nagar", "Murugan", "Order", "₹1,45,000"],
      ["11:00", "Ananda Bhavan Provisions, Madurai", "—", "Not converted", "—"],
    ]);
  });
  it("rejects things that are not reports and non-UUID ids", () => {
    expect(panelFrom(null)).toBeNull();
    expect(panelFrom({ officer_id: 3 })).toBeNull();
    expect(isReportId(REPORT)).toBe(true);
    for (const v of ["../../x", "", "abc", undefined, 5]) expect(isReportId(v)).toBe(false);
  });
});

describe("stripPrint", () => {
  it("removes only the trailing @media print block", () => {
    const base = "a {\n  b: c;\n}\n";
    expect(stripPrint(`${base}\n@media print {\n  x {\n    y: z;\n  }\n}\n`)).toBe(base);
    expect(stripPrint(base)).toBe(base);
  });
});
