// T3.4: visits list and detail drawer. Rows are appended through the fake's REST API (service key), never re-seeded.
// Seeded phones are encrypted with E2E_DATA_KEY (set by playwright.config.ts, the app's FIELD_ASSIST_DATA_KEY).
import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const OFFICER = "00000000-0000-4000-8000-000000000002";
const PHONE = "9876543210";
/** The app's encryptPhone; `server-only` throws outside the Next bundler, so stub it in the require cache first. */
async function encrypt(p: string) {
  const req = createRequire(__filename);
  req.cache[req.resolve("server-only")] = { id: "server-only", exports: {}, loaded: true } as unknown as NodeJS.Module;
  const { encryptPhone } = await import("../lib/crypto");
  return encryptPhone(p, Buffer.from(process.env.E2E_DATA_KEY!, "base64"));
}
const DAY_MS = 86_400_000;
const istDay = (offset: number) => new Date(Date.now() + 330 * 60_000 - offset * DAY_MS).toISOString().slice(0, 10);
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };

async function insert(table: string, rows: unknown[]) {
  const res = await fetch(`${FAKE}/rest/v1/${table}`, {
    method: "POST",
    headers: { ...svc, "content-type": "application/json", prefer: "return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`insert ${table}: ${res.status}`);
}
async function upload(key: string, type: string) {
  const res = await fetch(`${FAKE}/storage/v1/object/${key}`, { method: "POST", headers: { ...svc, "content-type": type }, body: new Uint8Array([1, 2, 3]) });
  if (!res.ok) throw new Error(`upload ${key}: ${res.status}`);
}

// One day and one id block per project so the two projects' rows never collide.
const mobile = (p: string) => p === "mobile";
const dayFor = (p: string) => istDay(mobile(p) ? 5 : 6);
const idFor = (p: string, n: number) => `00000000-0000-4000-8000-0000000008${mobile(p) ? "b" : "a"}${n}`;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, info) => {
  const p = info.project.name;
  const day = dayFor(p);
  const at = (hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();
  const folder = `${OFFICER}/${day}`;
  const shop = (n: number) => `${folder}/${idFor(p, n)}`;
  const photo = (visit: string, kind: string, path: string, extra: Record<string, unknown> = {}) => ({
    visit_id: visit, officer_id: OFFICER, kind, path: `visit-photos/${path}.jpg`, lat: 13.0418, lng: 80.2341, accuracy_m: 12,
    taken_at: at("10:29"), distance_from_shop_m: 35, ping_distance_m: 40, ...extra,
  });
  await upload(`visit-photos/${shop(1)}.jpg`, "image/jpeg");
  await upload(`visit-photos/${shop(2)}.jpg`, "image/jpeg");
  await upload(`visit-photos/${shop(3)}.jpg`, "image/jpeg");
  await upload(`visit-photos/${shop(4)}.jpg`, "image/jpeg");
  await upload(`visit-audio/${shop(5)}.webm`, "audio/webm");
  const base = { officer_id: OFFICER, officer_name: "Karthik Subramanian", work_date: day, phone_enc: await encrypt(PHONE), not_converted_reason: null, lat: 13.0418, lng: 80.2341 };
  await insert("visits_v", [
    {
      ...base, id: idFor(p, 1), created_at: at("10:30"), shop_name: "Sri Murugan Stores, T. Nagar", shopkeeper_name: "Murugan Selvam", area: "T. Nagar",
      outcome: "order", order_value: 1450, order_notes: "<b>3 cartons</b> of Assam dust", audio_path: `visit-audio/${shop(5)}.webm`,
    },
    {
      ...base, id: idFor(p, 2), created_at: at("11:15"), shop_name: "Ananda Bhavan Provisions, Madurai", shopkeeper_name: "Lakshmi Narayanan", area: "Anna Nagar",
      outcome: "not_converted", order_value: null, order_notes: null, not_converted_reason: "Stock full", audio_path: null,
    },
  ]);
  await insert("photos", [
    photo(idFor(p, 1), "shop_front", shop(1)),
    photo(idFor(p, 1), "shop_banner", shop(2), { distance_from_shop_m: 150, ping_distance_m: 620 }),
    photo(idFor(p, 1), "shop_selfie", shop(3), { ping_distance_m: null }),
    photo(idFor(p, 2), "shop_front", shop(4)),
  ]);
});

test("list: columns, masked phone, failed-location badge, filters, axe, no sideways scroll", async ({ page }, info) => {
  const p = info.project.name;
  await loginAs(page);
  await page.goto(`/visits?date=${dayFor(p)}`);
  await expect(page.getByRole("heading", { name: "Visits", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sri Murugan Stores, T. Nagar" })).toBeVisible();
  await expect(page.getByText("Ananda Bhavan Provisions, Madurai")).toBeVisible();
  await expect(page.getByText("Location check failed")).toHaveCount(1); // visit 1 only: visit 2's photo is within limits
  await expect(page.getByText("Murugan Selvam")).toBeVisible();
  await expect(page.getByText("+91 •••••• 3210").first()).toBeVisible();
  await expect(page.getByText(PHONE)).toHaveCount(0);
  await expect(page.getByText("Karthik Subramanian").first()).toBeVisible();
  await expect(page.getByText("₹1,450")).toBeVisible();
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "visits-list");

  await page.getByLabel("Outcome").selectOption("not_converted");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/outcome=not_converted/);
  await expect(page.getByText("Sri Murugan Stores, T. Nagar")).toHaveCount(0);
  await expect(page.getByText("Ananda Bhavan Provisions, Madurai")).toBeVisible();
});

test("empty day shows the empty state; junk and future filters fall back to today", async ({ page }) => {
  await loginAs(page);
  await page.goto(`/visits?date=${istDay(20)}`);
  await expect(page.getByText("No visits match these filters.")).toBeVisible();
  await page.goto("/visits?date=2999-01-01&officer=../../x&outcome=won");
  await expect(page.getByRole("heading", { name: "Visits", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Date")).toHaveValue(istDay(0));
});

test("clicking a shop opens the drawer over the list; Close returns to the list", async ({ page }, info) => {
  const p = info.project.name;
  await loginAs(page);
  await page.goto(`/visits?date=${dayFor(p)}`);
  await page.getByRole("link", { name: "Sri Murugan Stores, T. Nagar" }).click();
  const dialog = page.getByRole("dialog", { name: "Sri Murugan Stores, T. Nagar" });
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/visits/${idFor(p, 1)}$`));
  await expect(dialog.getByText(PHONE)).toBeVisible(); // AC3: the drawer shows the full number
  await expect(dialog.getByText("<b>3 cartons</b> of Assam dust")).toBeVisible(); // HTML in notes is text
  await expect(dialog.getByRole("img", { name: "Shop front photo" })).toHaveAttribute("src", /\/storage\/v1\/object\/sign\/visit-photos\//);
  await expect(dialog.getByText("35 m from shop").first()).toBeVisible();
  await expect(dialog.getByText("150 m from shop")).toBeVisible(); // exactly 150 m passes
  await expect(dialog.getByText("0.6 km from tracked location")).toBeVisible();
  await expect(dialog.getByText("matches tracked location (40 m)")).toBeVisible();
  await expect(dialog.getByText("no tracked location within ±10 min")).toBeVisible();
  await expect(dialog.getByText(/taken 10:29:00 IST/).first()).toBeVisible();
  await expect(dialog.locator("audio[controls][preload=none]")).toHaveAttribute("src", /\/storage\/v1\/object\/sign\/visit-audio\//);
  await axeClean(page);
  await shot(page, "visits-drawer");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/visits\?date=/);
});

test("detail page (hard load): missing photo slot labelled, no voice note, no style attributes (Next route announcer aside)", async ({ page }, info) => {
  const p = info.project.name;
  await loginAs(page);
  await page.goto(`/visits/${idFor(p, 2)}`);
  await expect(page.getByRole("heading", { name: "Ananda Bhavan Provisions, Madurai", level: 1 })).toBeVisible();
  await expect(page.getByText("No photo for this slot")).toHaveCount(2);
  await expect(page.getByText("No voice note recorded")).toBeVisible();
  await expect(page.locator("audio")).toHaveCount(0);
  await expect(page.getByText("Stock full")).toBeVisible();
  expect(await page.locator("[style]:not(next-route-announcer, #__next-route-announcer__)").evaluateAll((els) => els.map((e) => e.outerHTML.slice(0, 120)))).toEqual([]);
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "visits-detail");
});

test("a path-like, non-UUID or unknown id is a 404", async ({ page }) => {
  await loginAs(page);
  for (const id of ["..%2F..%2Fx", "not-a-uuid", "00000000-0000-4000-8000-0000000000ff"]) {
    const res = await page.goto(`/visits/${id}`);
    expect(res?.status()).toBe(404);
    await expect(page.getByText("Page not found")).toBeVisible();
  }
});

test("anonymous visitors are sent to /login", async ({ page }) => {
  await page.goto("/visits");
  await expect(page).toHaveURL(/\/login/);
});
