// T3.2: overview and live map. Rows go into the fake through its REST API (service key), never re-seeded.
import { expect, test, type Page } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}`, "content-type": "application/json" };
const id = (n: number) => `00000000-0000-4000-8000-0000000c3a${String(n).padStart(2, "0")}`;
// Distinct from the accounts-edge officer's name: the fake lists every officer profile, so a shared name would match twice.
const XSS = '<img src=x onerror="window.__xss=1">Overview';

async function insert(table: string, rows: unknown[]) {
  const res = await fetch(`${FAKE}/rest/v1/${table}`, { method: "POST", headers: { ...svc, prefer: "return=minimal" }, body: JSON.stringify(rows) });
  if (!res.ok) throw new Error(`insert ${table}: ${res.status} ${await res.text()}`);
}

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const base = { active: true, attendance_id: null, visits_today: 0, orders_today: 0, last_lat: null, last_lng: null, last_seen: null, location_off_since: null, status: "not_checked_in" };

test.describe.configure({ mode: "serial" }); // one worker per project, so beforeAll runs once

// The two projects share one fake and the page shows every row, so the data is seeded exactly once: desktop seeds.
// Mobile waits for it (and seeds itself only if it runs alone). last_seen of the live officers is set ahead of now,
// so they stay "live" however long the suite runs.
const seeded = async () => (await (await fetch(`${FAKE}/rest/v1/employee_today_v?select=id&id=eq.${id(6)}`, { headers: svc })).json()).length === 1;
test.beforeAll(async ({}, info) => {
  test.setTimeout(180_000);
  if (info.project.name !== "desktop") {
    for (let i = 0; i < 100 && !(await seeded()); i++) await new Promise((r) => setTimeout(r, 1000));
  }
  if (await seeded()) return;
  const row = (n: number, name: string, o: Record<string, unknown>) => ({ ...base, id: id(n), username: `ov.officer${n}`, full_name: name, ...o });
  await insert("employee_today_v", [
    row(1, "Karthik Subramanian", { status: "working", attendance_id: id(21), visits_today: 4, orders_today: 2, last_lat: 13.0827, last_lng: 80.2707, last_seen: ago(-60) }), // Chennai
    row(2, "Meenakshi Sundaram", { status: "finished", attendance_id: id(22), visits_today: 5, orders_today: 3, last_lat: 9.9252, last_lng: 78.1198, last_seen: ago(600) }), // Madurai, idle
    row(3, "Lakshmi Narayanan", { status: "working", attendance_id: id(23), visits_today: 3, orders_today: 1, last_lat: 12.9716, last_lng: 77.5946, last_seen: ago(-60) }), // Bengaluru
    row(4, "Venkatesh Reddy", { status: "working", attendance_id: id(24), visits_today: 2, orders_today: 1, last_lat: 17.385, last_lng: 78.4867, last_seen: ago(12), location_off_since: ago(12) }), // Hyderabad, location off
    row(5, "Anitha Menon", { status: "checked_in", attendance_id: id(25), visits_today: 1, last_lat: 9.9312, last_lng: 76.2673, last_seen: ago(-60) }), // Kochi
    row(6, XSS, {}), // no location
  ]);
  const order = (att: number, v: number) => ({ attendance_id: id(att), outcome: "order", order_value: v, created_at: ago(30) });
  await insert("visits", [
    order(21, 1800),
    order(21, 1250),
    order(23, 2400),
    order(24, 900),
    order(22, 500),
    order(22, 700),
    order(22, 600),
    { attendance_id: id(25), outcome: "not_converted", order_value: null, created_at: ago(20) },
  ]);
});

const kpi = (page: Page, label: string) => page.locator("dl[aria-label=Today] div", { hasText: label }).locator("dd");

test("KPIs, map, list, popup, inert names, layout, axe", async ({ page }, info) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) violations.push(m.text());
  });
  await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  await loginAs(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();

  await expect(kpi(page, "Checked in")).toHaveText("5");
  await expect(kpi(page, "Working")).toHaveText("3");
  await expect(kpi(page, "Visits today")).toHaveText("15");
  await expect(kpi(page, "Orders today")).toHaveText("7");
  await expect(kpi(page, "Value today")).toHaveText("₹8,150");
  await expect(kpi(page, "Location off")).toHaveText("1");

  const map = page.getByRole("region", { name: /Live map/ });
  await expect(map.locator(".leaflet-marker-icon")).toHaveCount(5); // the officer without a location has no marker
  await expect(map.locator(".leaflet-marker-icon .off")).toHaveCount(1);
  await expect(map.locator(".leaflet-marker-icon .idle")).toHaveCount(1);
  await expect(map.locator(".leaflet-control-attribution")).toContainText("OpenStreetMap");

  await expect(page.getByText(XSS, { exact: true })).toBeVisible(); // text, not an element
  expect(await page.locator("img[src=x]").count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  await expect(page.getByRole("button", { name: /Not checked in/ }).filter({ hasText: XSS })).toHaveCount(1); // the row without a location
  await expect(page.getByRole("button", { name: /Venkatesh Reddy/ }).getByText("Location off")).toBeVisible();

  await map.locator(".leaflet-marker-icon", { hasText: "KS" }).click();
  const pop = map.locator(".leaflet-popup-content");
  await expect(pop).toContainText("Karthik Subramanian");
  await expect(pop.getByRole("link", { name: "View route" })).toHaveAttribute("href", new RegExp(String.raw`^/routes\?officer=${id(1)}&date=\d{4}-\d\d-\d\d$`));

  const m = (await map.boundingBox())!;
  const t = (await page.getByRole("heading", { name: "Field team now" }).boundingBox())!;
  if (info.project.name === "desktop") {
    expect(t.x).toBeGreaterThan(m.x + m.width - 1); // side by side
  } else {
    expect(t.y).toBeGreaterThan(m.y + m.height - 1); // stacked
    expect(m.width).toBeGreaterThan(375 - 40);
    expect(Math.abs(m.height - 812 * 0.6)).toBeLessThan(2);
  }

  // No style attribute in our markup (Leaflet sets its own inside the map container).
  // Next injects its own route announcer with inline styles; that is not our markup.
  expect(await page.locator("[style]:not(.leaflet-container):not(.leaflet-container *):not(next-route-announcer):not(next-route-announcer *)").count()).toBe(0);
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "overview");
  expect(violations).toEqual([]);
});

test("a list row opens that officer's popup", async ({ page }) => {
  await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  await loginAs(page);
  await page.goto("/");
  await expect(page.locator(".leaflet-marker-icon")).toHaveCount(5);
  await page.getByRole("button", { name: /Lakshmi Narayanan/ }).click();
  await expect(page.locator(".leaflet-popup-content")).toContainText("Lakshmi Narayanan");
});

test("anonymous /api/live is 401", async ({ request }) => {
  const res = await request.get("/api/live", { failOnStatusCode: false });
  expect(res.status()).toBe(401);
});

test("the admin gets no-store JSON", async ({ page }) => {
  await loginAs(page);
  const res = await page.request.get("/api/live");
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe("no-store");
  expect((await res.json()).length).toBeGreaterThanOrEqual(6);
});

test("polls every 20 s, pauses while hidden, never stacks requests", async ({ page }) => {
  await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  await page.addInitScript(() => {
    const w = window as unknown as { __hidden: boolean };
    w.__hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => w.__hidden });
  });
  await loginAs(page);
  let calls = 0;
  let release: (() => void) | undefined;
  let hold: Promise<void> | null = null;
  await page.route("**/api/live", async (r) => {
    calls += 1;
    if (hold) await hold;
    await r.continue();
  });
  await page.clock.install();
  await page.goto("/");
  await expect(kpi(page, "Working")).toHaveText("3"); // the first snapshot comes with the page
  expect(calls).toBe(0);

  // The next tick is scheduled only after a response lands, so advance the fake clock until it fires.
  const advanceTo = async (target: number) => {
    for (let i = 0; i < 20 && calls < target; i++) {
      await page.clock.runFor(20_100);
      await page.waitForTimeout(300); // let the request reach the route handler before looking at the count
    }
    expect(calls).toBe(target);
  };
  await advanceTo(1);

  // A slow response: no further request while it is pending.
  hold = new Promise<void>((res) => (release = res));
  await advanceTo(2);
  await page.clock.runFor(120_000);
  expect(calls).toBe(2);
  hold = null;
  release!();
  await advanceTo(3);

  // Hidden: the loop ends. Visible again: an immediate refresh.
  await page.waitForTimeout(1000); // let the last response settle
  await page.evaluate(() => ((window as unknown as { __hidden: boolean }).__hidden = true));
  await page.clock.runFor(20_100);
  const before = calls;
  await page.clock.runFor(120_000);
  expect(calls).toBe(before);
  await page.evaluate(() => {
    (window as unknown as { __hidden: boolean }).__hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => calls).toBe(before + 1);
});
