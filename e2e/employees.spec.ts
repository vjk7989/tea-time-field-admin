// T3.1b: employees page. Rows are appended to employee_today_v through the fake's REST API (service key).
import { expect, test } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

async function insert(table: string, rows: unknown[]) {
  const res = await fetch(`${FAKE}/rest/v1/${table}`, { method: "POST", headers: { ...svc, "content-type": "application/json", prefer: "return=minimal" }, body: JSON.stringify(rows) });
  if (!res.ok) throw new Error(`insert ${table}: ${res.status}`);
}

const mobile = (p: string) => p === "mobile";
const idFor = (p: string, n: number) => `00000000-0000-4000-8000-0000000e5${mobile(p) ? "b" : "a"}${n}`;

// One worker per project runs this file, so beforeAll seeds once per project (no duplicate rows).
test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, info) => {
  const p = info.project.name;
  const day = istToday();
  const at = (hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const uid = `00000000-0000-4000-8000-00000000e5${mobile(p) ? "b" : "a"}1`;
  const selfie = `checkin-selfies/${uid}/${day}/${uid}.jpg`;
  // Idempotent: a retried test re-runs this hook.
  const ids = [1, 2, 3, 4, 5].map((n) => idFor(p, n));
  for (const id of ids) await fetch(`${FAKE}/rest/v1/employee_today_v?id=eq.${id}`, { method: "DELETE", headers: svc });
  const up = await fetch(`${FAKE}/storage/v1/object/${selfie}`, { method: "POST", headers: { ...svc, "content-type": "image/jpeg", "x-upsert": "true" }, body: new Uint8Array([1, 2, 3]) });
  if (!up.ok) throw new Error(`upload: ${up.status}`);
  const base = {
    attendance_id: null, beat: null, distributor_name: null, joint_working: null, joint_role: null, joint_name: null, checked_in_at: null, work_started_at: null,
    work_ended_at: null, selfie_path: null, visits_today: 0, orders_today: 0, last_lat: null, last_lng: null, last_seen: null, status: "not_checked_in", location_off_since: null,
  };
  const working = { status: "working", checked_in_at: at("09:20"), work_started_at: at("09:30") };
  await insert("employee_today_v", [
    { ...base, ...working, id: idFor(p, 1), username: "lakshmi.n", full_name: "Lakshmi Narayanan", hq: "Madurai", active: true, beat: "Anna Nagar – KK Nagar",
      distributor_name: "Sri Meenakshi Distributors", joint_working: false, visits_today: 4, orders_today: 2, selfie_path: selfie, last_seen: ago(3) },
    { ...base, ...working, id: idFor(p, 2), username: "karthik.s", full_name: "Karthik Subramanian", hq: "Coimbatore", active: true, beat: "R.S. Puram – Gandhipuram",
      distributor_name: "Kovai Tea Traders", joint_working: true, joint_role: "TSM", joint_name: "Ramesh Iyer", visits_today: 1, last_seen: ago(1) },
    { ...base, ...working, id: idFor(p, 3), username: "meenakshi.s", full_name: "Meenakshi Sundaram", hq: "Chennai", active: true, beat: "T. Nagar – Mylapore",
      distributor_name: "Chennai Beverage Agencies", joint_working: false, location_off_since: at("09:30") },
    { ...base, id: idFor(p, 4), username: "venkatesh.r", full_name: "Venkatesh Rao", hq: "Tiruchirappalli", active: true },
    { ...base, id: idFor(p, 5), username: "divya.k", full_name: "Divya Krishnan", hq: "Salem", active: false },
  ]);
});

test.afterAll(async ({}, info) => {
  // Leave no rows behind: the overview KPIs count every row in the shared fake.
  for (const n of [1, 2, 3, 4, 5]) await fetch(`${FAKE}/rest/v1/employee_today_v?id=eq.${idFor(info.project.name, n)}`, { method: "DELETE", headers: svc });
});

const row = (page: import("@playwright/test").Page, name: string) => page.getByRole("row").filter({ hasText: name }).filter({ hasNotText: "ov.officer" }).first(); // overview.spec leaves same-named officers

test("table: columns, joint working, location-off pill, never checked in, inactive, selfie, route link", async ({ page }) => {
  await loginAs(page);
  await page.goto("/employees");
  await expect(page.getByRole("heading", { name: "Employees", level: 1 })).toBeVisible();

  const lak = row(page, "Lakshmi Narayanan");
  for (const t of ["lakshmi.n", "Madurai", "Anna Nagar – KK Nagar", "Sri Meenakshi Distributors", "Working", "09:20"]) await expect(lak.getByText(t, { exact: true }).first()).toBeVisible();
  await expect(lak.getByText(/^[0-9]+ min ago$/)).toBeVisible();
  const img = lak.getByRole("img", { name: /Check-in selfie of Lakshmi Narayanan/ });
  await expect(img).toHaveAttribute("src", /\/storage\/v1\/object\/sign\//);
  const routeHref = new RegExp("^/routes[?]officer=00000000-0000-4000-8000-0000000e5[ab]1&date=" + istToday() + "$");
  await expect(lak.getByRole("link", { name: /Route/ })).toHaveAttribute("href", routeHref);

  await expect(row(page, "Karthik Subramanian").getByText("TSM · Ramesh Iyer")).toBeVisible();
  await expect(row(page, "Meenakshi Sundaram").getByText("Location off since 09:30")).toBeVisible();
  const never = row(page, "Venkatesh Rao");
  await expect(never.getByText("Not checked in")).toBeVisible();
  await expect(never.getByText("never today")).toBeVisible();
  await expect(never.getByRole("img")).toHaveCount(0);
  await expect(row(page, "Divya Krishnan").getByText("Inactive")).toBeVisible();
  await row(page, "Divya Krishnan").getByRole("button", { name: /Manage/ }).click();
  await expect(page.getByRole("dialog", { name: /Manage Divya Krishnan/ }).getByRole("button", { name: /Reactivate/ })).toBeVisible();
  await page.keyboard.press("Escape");

  expect(await page.locator("[style]:not([style=\"\"], next-route-announcer, #__next-route-announcer__)").evaluateAll((els) => els.map((e) => e.outerHTML.slice(0, 120)))).toEqual([]);
  await noHorizontalScroll(page);
  await expect(page.getByRole("region", { name: "Employees table" })).toHaveAttribute("tabindex", "0");
  await axeClean(page);
  await shot(page, "employees-table");
});

test("Add officer opens the form in a Sheet; Escape closes it; axe clean while open", async ({ page }) => {
  await loginAs(page);
  await page.goto("/employees");
  await expect(page.getByLabel("Full name")).toHaveCount(0);
  await page.getByRole("button", { name: "Add officer" }).click();
  const dialog = page.getByRole("dialog", { name: "Add officer" });
  await expect(dialog).toBeVisible();
  for (const l of ["Full name", "HQ", "Username", "Temporary password"]) await expect(dialog.getByLabel(l)).toBeVisible();
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "employees-sheet");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add officer" })).toBeFocused();
});
