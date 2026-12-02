// T3.3b: day route page. Rows are appended through the fake's REST API (service key), never re-seeded.
import { expect, test } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const OFFICER = "00000000-0000-4000-8000-000000000002"; // field.off, seeded by global-setup
const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const DAY_MS = 86_400_000;

const istDay = (offset: number) => new Date(Date.now() + 330 * 60_000 - offset * DAY_MS).toISOString().slice(0, 10);
// One day per project so the two projects' rows never collide (no shared mutable state).
const dayFor = (project: string) => istDay(project === "mobile" ? 3 : 2);

async function insert(table: string, rows: unknown[]) {
  const res = await fetch(`${FAKE}/rest/v1/${table}`, {
    method: "POST",
    headers: { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`insert ${table}: ${res.status}`);
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, info) => {
  const day = dayFor(info.project.name);
  const at = (hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();
  const attId = `00000000-0000-4000-8000-0000000007${info.project.name === "mobile" ? "b" : "a"}1`;
  const shopId = `00000000-0000-4000-8000-0000000005${info.project.name === "mobile" ? "b" : "a"}1`;
  await insert("attendance", [
    { id: attId, officer_id: OFFICER, work_date: day, checked_in_at: at("09:00"), checkin_lat: 12.9, checkin_lng: 77.6, work_started_at: at("09:00"), work_ended_at: at("15:00") },
  ]);
  await insert("shops", [{ id: shopId, name: "Sri <b>Stores</b>", lat: 12.905, lng: 77.605 }]);
  await insert("visits", [
    { attendance_id: attId, shop_id: shopId, outcome: "order", order_value: 900, lat: 12.902, lng: 77.602, created_at: at("09:30") },
    { attendance_id: attId, shop_id: shopId, outcome: "not_converted", lat: 12.905, lng: 77.605, created_at: at("10:10") },
  ]);
  const ping = (hh: number, mm: number, i: number) => ({
    officer_id: OFFICER, lat: 12.9 + i * 0.0005, lng: 77.6 + i * 0.0005, accuracy_m: 10,
    recorded_at: at(`${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`),
  });
  await insert("location_pings", [
    ...[0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20].map((m, i) => ping(9, m, i)),
    ...[0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20].map((m, i) => ping(10, m, 11 + i)),
  ]);
});

test("no officer: asks to choose an employee; axe clean", async ({ page }) => {
  await loginAs(page);
  await page.goto("/routes");
  await expect(page.getByRole("heading", { name: "Choose an employee", level: 2 })).toBeVisible();
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "route-choose");
});

test("an admin's UUID or junk as officer is treated as no employee", async ({ page }) => {
  await loginAs(page);
  for (const o of [ADMIN_ID, "../../x"]) {
    await page.goto(`/routes?officer=${encodeURIComponent(o)}&date=${istDay(0)}`);
    await expect(page.getByRole("heading", { name: "Choose an employee", level: 2 })).toBeVisible();
  }
});

test("dates in the future or 30 days ago show the 30-day window; today without attendance says not checked in", async ({ page }) => {
  await loginAs(page);
  for (const d of [istDay(-1), istDay(30)]) {
    await page.goto(`/routes?officer=${OFFICER}&date=${d}`);
    await expect(page.getByText(/30 days/).first()).toBeVisible();
  }
  const today = istDay(0);
  await page.goto(`/routes?officer=${OFFICER}&date=${today}`);
  await expect(page.getByRole("heading", { name: `Not checked in on ${today}` })).toBeVisible();
  await axeClean(page);
});

test("29 days ago is accepted", async ({ page }) => {
  await loginAs(page);
  const d = istDay(29);
  await page.goto(`/routes?officer=${OFFICER}&date=${d}`);
  await expect(page.getByRole("heading", { name: `Not checked in on ${d}` })).toBeVisible();
});

test("day with gaps: map, markers, dashed lines, timeline, totals, layout, axe", async ({ page }, info) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) violations.push(m.text());
  });
  await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  await loginAs(page);
  const day = dayFor(info.project.name);
  await page.goto(`/routes?officer=${OFFICER}&date=${day}`);

  await expect(page.getByRole("heading", { level: 1, name: "Day route" })).toBeVisible();
  await expect(page.getByText("Location off 09:20–10:00 (40 min)")).toBeVisible();
  await expect(page.getByText("Location off 10:20–15:00 (280 min)")).toBeVisible();
  await expect(page.getByText("Location off since")).toHaveCount(0); // work ended
  const totals = page.locator("dl");
  await expect(totals).toContainText("Visits");
  await expect(totals.locator("div", { hasText: "Orders" }).locator("dd")).toHaveText("1");
  await expect(totals.locator("div", { hasText: "Visits" }).locator("dd")).toHaveText("2");
  await expect(page.getByText("1. Sri <b>Stores</b>")).toBeVisible(); // escaped, not parsed

  const map = page.getByRole("region", { name: /Route map/ });
  await expect(map.locator(".leaflet-marker-icon")).toHaveCount(3); // check-in + 2 visits
  await expect(map.getByText("1", { exact: true })).toBeVisible();
  expect(await map.locator(".leaflet-overlay-pane path[stroke-dasharray]").count()).toBeGreaterThanOrEqual(1);
  await map.locator(".leaflet-marker-icon", { hasText: "1" }).click();
  await expect(map.locator(".leaflet-popup-content")).toContainText("Sri <b>Stores</b>");
  expect(await map.locator(".leaflet-popup-content b").count()).toBe(0);

  const slider = page.getByRole("slider");
  expect((await slider.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  const m = (await map.boundingBox())!;
  const t = (await page.getByRole("heading", { name: "Timeline" }).boundingBox())!;
  if (info.project.name === "desktop") expect(t.x).toBeGreaterThan(m.x + m.width - 1); // split
  else expect(t.y).toBeGreaterThan(m.y + m.height - 1); // stacked

  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "route-day");
  expect(violations).toEqual([]);
});
