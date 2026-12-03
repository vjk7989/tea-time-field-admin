// T3.5b: daily reports page and unread badge. reports_for_day / mark_report_read are canned through the fake's
// global rpc-stub, scoped to the rep.admin account (so other specs never see them). Stubs are set once and never changed, so the projects cannot interfere.
import { expect, test } from "@playwright/test";
import { axeClean, loginAs as login, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const DAY = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();
const REP = "00000000-0000-4000-8000-0000000e0012"; // rep.admin, seeded by global-setup
const loginAs = (page: Parameters<typeof login>[0]) => login(page, "rep.admin");
const R1 = "00000000-0000-4000-8000-0000000c0001";
const R3 = "00000000-0000-4000-8000-0000000c0003";
const R2 = "00000000-0000-4000-8000-0000000c0002";
const O1 = "00000000-0000-4000-8000-000000000002";

const summary = {
  beat: "T. Nagar – Pondy Bazaar", distributor_name: "Sri Balaji Agencies, Chennai", joint_working: true, joint_role: "TSM", joint_name: "Ramesh Iyer",
  visits: 2, orders: 1, order_value: 145000, km: 12.4,
  visit_list: [
    { at: at("10:00"), shop_name: "Sri Murugan Stores, T. Nagar", shopkeeper_name: "Murugan Selvam", outcome: "order", order_value: 145000 },
    { at: at("11:30"), shop_name: "Ananda Bhavan Provisions, Madurai", shopkeeper_name: "<i>Lakshmi</i> Narayanan", outcome: "not_converted", order_value: null },
  ],
};
const base = { username: "x", attendance_id: "a", sent_at: at("17:00"), sent_via: "finish" };
const ROWS = [
  { ...base, officer_id: O1, full_name: "Karthik Subramanian", hq: "Chennai", checked_in_at: at("09:00"), work_started_at: at("09:00"), work_ended_at: at("17:00"), report_id: R1, read_at: null, summary, status: "sent" },
  { ...base, officer_id: "o2", full_name: "Lakshmi Priya", hq: "Madurai", checked_in_at: at("09:10"), work_started_at: at("09:10"), work_ended_at: at("21:00"), report_id: R2, sent_via: "auto", read_at: at("21:30"), summary: { ...summary, beat: "Anna Nagar – Meenakshi Bazaar", distributor_name: "Kalyani Traders, Madurai", joint_working: false, visits: 0, orders: 0, order_value: 0, km: 0, visit_list: [] }, status: "auto_sent" },
  { ...base, officer_id: "o5", full_name: "Gone Report Officer", hq: "Salem", checked_in_at: at("09:30"), work_started_at: at("09:30"), work_ended_at: at("17:30"), report_id: R3, read_at: at("18:00"), summary, status: "sent" },
  { ...base, officer_id: "o3", full_name: "Senthil Kumar", hq: "Coimbatore", checked_in_at: at("09:20"), work_started_at: at("09:20"), work_ended_at: null, report_id: null, read_at: null, summary: null, status: "working" },
  { ...base, officer_id: "o4", full_name: "Divya Bharathi", hq: "Tirunelveli", attendance_id: null, checked_in_at: null, work_started_at: null, work_ended_at: null, report_id: null, read_at: null, summary: null, status: "not_checked_in" },
];
const REPORT_JSON = { id: R1, officer_id: O1, work_date: DAY, summary };

async function stub(name: string, body: unknown) {
  const res = await fetch(`${FAKE}/__fake/rpc-stub/${name}`, { method: "POST", body: JSON.stringify({ ...(body as object), user: REP }) });
  if (!res.ok) throw new Error(`stub ${name}: ${res.status}`);
}
const good = async () => {
  await stub("reports_for_day", { result: ROWS });
  await stub("mark_report_read", { result: REPORT_JSON, errorsFor: { arg: "p_id", values: { [R3]: "not_found" } } });
};

test.beforeAll(good);

const HEADERS = ["Officer", "HQ", "Beat", "Distributor", "Joint working", "Check-in", "Finished", "Visits", "Orders", "Order value", "Distance", "Status"];

test("list: columns in order, unread bold, statuses, badge, axe, no sideways scroll", async ({ page }) => {
  await loginAs(page);
  await page.goto("/reports");
  await expect(page.getByRole("heading", { name: "Daily reports", level: 1 })).toBeVisible();
  await expect(page.locator("thead th")).toHaveText(HEADERS); // visually hidden under 640 px, still in the DOM
  await expect(page.getByText("T. Nagar – Pondy Bazaar").first()).toBeVisible();
  await expect(page.getByText("Sri Balaji Agencies, Chennai").first()).toBeVisible();
  await expect(page.getByText("Auto-sent")).toBeVisible();
  await expect(page.getByText("Working", { exact: true })).toBeVisible();
  await expect(page.getByText("Not checked in")).toBeVisible();
  await expect(page.getByText("₹1,45,000").first()).toBeVisible();
  await expect(page.locator("[data-unread=true]")).toHaveCount(1); // Karthik only; Lakshmi is read
  expect(await page.locator("[data-unread=true]").evaluate((e) => getComputedStyle(e).fontWeight)).toBe("700");
  // The stub returns the same rows for today and yesterday: 1 unread each.
  await expect(page.getByRole("link", { name: /Daily reports/ })).toContainText("2 unread reports");
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "reports-list");
});

test("opening a report marks it read and shows the panel; no Email to me", async ({ page }) => {
  await loginAs(page);
  await page.goto("/reports");
  await page.getByRole("button", { name: /Karthik Subramanian/ }).click();
  const panel = page.getByRole("region", { name: new RegExp(`Karthik Subramanian · ${DAY}`) });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Beat: T. Nagar – Pondy Bazaar")).toBeVisible();
  await expect(panel.getByText("Joint working: Yes · TSM Ramesh Iyer")).toBeVisible();
  await expect(panel.getByText("Sri Murugan Stores, T. Nagar")).toBeVisible();
  await expect(panel.getByText("<i>Lakshmi</i> Narayanan")).toBeVisible(); // HTML is text
  await expect(panel.getByRole("link", { name: "Open route" })).toHaveAttribute("href", `/routes?officer=${O1}&date=${DAY}`);
  await expect(page.getByText("Email to me")).toHaveCount(0);
  await expect(page.locator("[data-unread=true]")).toHaveCount(0); // now read
  await page.evaluate(() => {
    (window as unknown as { __printed: number }).__printed = 0;
    window.print = () => void ((window as unknown as { __printed: number }).__printed += 1);
  });
  await panel.getByRole("button", { name: "Print / Save as PDF" }).click();
  expect(await page.evaluate(() => (window as unknown as { __printed: number }).__printed)).toBe(1);
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "reports-panel");
});

test("a junk or future date falls back to today", async ({ page }) => {
  await loginAs(page);
  await page.goto("/reports?date=2999-01-01");
  await expect(page.getByLabel("Date")).toHaveValue(DAY);
  await page.goto("/reports?date=../../x");
  await expect(page.getByLabel("Date")).toHaveValue(DAY);
});

test("anonymous visitors are sent to /login", async ({ page }) => {
  await page.goto("/reports");
  await expect(page).toHaveURL(/\/login/);
});

test("mark_report_read not_found (a report that vanished): an alert, no panel", async ({ page }) => {
  await loginAs(page);
  await page.goto("/reports");
  await page.getByRole("button", { name: /Gone Report Officer/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "no longer exists" })).toBeVisible();
  await expect(page.getByRole("region", { name: /Gone Report Officer/ })).toHaveCount(0);
});
