import { expect, test } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;

const OFFICERS = [
  { officer_id: "00000000-0000-4000-8000-00000000a001", full_name: "Karthik Subramanian (Chennai)", visits: 212, orders: 96, order_value: 1234567.5 },
  { officer_id: "00000000-0000-4000-8000-00000000a002", full_name: "Lakshmi Narayanan (Madurai)", visits: 180, orders: 54, order_value: 845200 },
  { officer_id: "00000000-0000-4000-8000-00000000a003", full_name: "Arjun Reddy (Hyderabad)", visits: 150, orders: 75, order_value: 2500000 },
  { officer_id: "00000000-0000-4000-8000-00000000a004", full_name: "Priya Venkatesh (Bengaluru)", visits: 98, orders: 20, order_value: 310450 },
  // inactive officer who still has visits in the window
  { officer_id: "00000000-0000-4000-8000-00000000a005", full_name: "Suresh Nair (Kochi)", visits: 40, orders: 0, order_value: 0 },
].map((o) => ({ ...o, conversion: o.visits ? o.orders / o.visits : 0 }));

// 30 ascending days ending 2026-12-03; day index 5 has zero visits and zero orders.
const DAILY = Array.from({ length: 30 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10);
  const visits = i === 5 ? 0 : 20 + ((i * 7) % 13);
  return { date: d, visits, orders: Math.floor(visits / 3), order_value: Math.floor(visits / 3) * 41250 };
});

const PAYLOAD = { from: "2026-11-04", to: "2026-12-03", days: 30, per_officer: OFFICERS, daily: DAILY, new_shops: 17 };

test.beforeAll(async () => {
  const res = await fetch(`${FAKE}/__fake/rpc-stub/analytics`, { method: "POST", body: JSON.stringify({ result: PAYLOAD }) });
  if (!res.ok) throw new Error(`rpc-stub failed: ${res.status}`);
});

test("range chips are anchors (role=button) with aria-pressed; default is 7 days", async ({ page }) => {
  await loginAs(page);
  await page.goto("/analytics");
  await expect(page.getByRole("heading", { name: "Analytics", level: 1 })).toBeVisible();
  for (const r of [7, 30, 90]) {
    await expect(page.getByRole("button", { name: `${r} days` })).toHaveAttribute("href", `/analytics?range=${r}`);
  }
  await expect(page.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "false");
});

test("selecting a chip marks it pressed; an invalid range falls back to 7", async ({ page }) => {
  await loginAs(page);
  await page.goto("/analytics");
  await page.getByRole("button", { name: "30 days" }).click();
  await expect(page).toHaveURL(/range=30$/);
  await expect(page.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
  for (const bad of ["5", "abc", "-1", "30x"]) {
    await page.goto(`/analytics?range=${bad}`);
    await expect(page.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  }
});

test("real data: 4 charts, en-IN values, no sideways scroll, axe clean, no CSP violations", async ({ page }) => {
  await loginAs(page);
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) violations.push(m.text());
  });
  await page.goto("/analytics?range=30");
  await expect(page.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("img", { name: /last 30 days/ })).toHaveCount(4);
  // stat cards: totals of the daily series, en-IN grouping with the rupee sign
  const sumValue = DAILY.reduce((t, d) => t + d.order_value, 0);
  const fmt = (n: number) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);
  await expect(page.getByText(fmt(sumValue), { exact: true })).toBeVisible();
  // officer table: lakh-style grouping, inactive officer present, zero-order conversion is 0.0%
  const table = page.getByRole("table", { name: undefined }).filter({ hasText: "Conversion" }).first();
  await expect(table.getByRole("row", { name: /Karthik Subramanian/ })).toContainText("₹12,34,567.50");
  await expect(table.getByRole("row", { name: /Arjun Reddy/ })).toContainText("₹25,00,000");
  await expect(table.getByRole("row", { name: /Suresh Nair/ })).toContainText("0.0%");
  await expect(table.getByRole("row", { name: /Arjun Reddy/ })).toContainText("50.0%");
  await expect(page.locator("svg [style], svg[style]")).toHaveCount(0);
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "analytics");
  expect(violations).toEqual([]);
});

test("charts fit the page width in both layouts", async ({ page }, info) => {
  await loginAs(page);
  await page.goto("/analytics?range=30");
  const charts = page.getByRole("img", { name: /last 30 days/ });
  await expect(charts).toHaveCount(4);
  const vw = page.viewportSize()!.width;
  const boxes = await charts.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()));
  for (const b of boxes) expect(b.right).toBeLessThanOrEqual(vw);
  const lefts = new Set(boxes.map((b) => Math.round(b.left)));
  expect(lefts.size).toBe(info.project.name === "mobile" ? 1 : 2); // one column vs 2x2 grid
});

test("analytics requires a session", async ({ page }) => {
  await page.goto("/analytics");
  await expect(page).toHaveURL(/\/login/);
});
