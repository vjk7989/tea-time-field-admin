// T3.6b edge cases in the browser: anonymous and officer-cookie requests refused, `range` fallbacks (missing,
// 8, abc, negative, huge, repeated param) with the right chip pressed, RPC errors (stubbed) with no leak, no
// `style`, chip tap targets, and layout + axe at 375 and 1280 (projects). The `analytics` RPC is a global stub
// on the fake (POST /__fake/rpc-stub/analytics); the error case swaps it briefly and restores the success
// payload (kept identical to e2e/analytics.spec.ts) in `finally`. Nothing here reseeds or resets the fake.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;
const BASE = `http://localhost:${process.env.E2E_APP_PORT || 3200}`;
const DOMAIN = "users.field-assist.internal";
const COOKIE = "__Host-fa-auth";

async function fakeSession(username: string) {
  const r = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: "canary-anon-key", "content-type": "application/json" },
    body: JSON.stringify({ email: `${username}@${DOMAIN}`, password: "password" }),
  });
  expect(r.status).toBe(200);
  return (await r.json()) as { access_token: string };
}
const plant = (ctx: BrowserContext, s: unknown) =>
  ctx.addCookies([
    { name: COOKIE, value: `base64-${Buffer.from(JSON.stringify(s)).toString("base64url")}`, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" },
  ]);
// Same success payload as e2e/analytics.spec.ts (that file can't be imported without re-registering its tests).
const OFFICERS = [
  { officer_id: "00000000-0000-4000-8000-00000000a001", full_name: "Karthik Subramanian (Chennai)", visits: 212, orders: 96, order_value: 1234567.5 },
  { officer_id: "00000000-0000-4000-8000-00000000a002", full_name: "Lakshmi Narayanan (Madurai)", visits: 180, orders: 54, order_value: 845200 },
  { officer_id: "00000000-0000-4000-8000-00000000a003", full_name: "Arjun Reddy (Hyderabad)", visits: 150, orders: 75, order_value: 2500000 },
  { officer_id: "00000000-0000-4000-8000-00000000a004", full_name: "Priya Venkatesh (Bengaluru)", visits: 98, orders: 20, order_value: 310450 },
  { officer_id: "00000000-0000-4000-8000-00000000a005", full_name: "Suresh Nair (Kochi)", visits: 40, orders: 0, order_value: 0 },
].map((o) => ({ ...o, conversion: o.visits ? o.orders / o.visits : 0 }));
const DAILY = Array.from({ length: 30 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10);
  const visits = i === 5 ? 0 : 20 + ((i * 7) % 13);
  return { date: d, visits, orders: Math.floor(visits / 3), order_value: Math.floor(visits / 3) * 41250 };
});
const PAYLOAD = { from: "2026-11-04", to: "2026-12-03", days: 30, per_officer: OFFICERS, daily: DAILY, new_shops: 17 };

async function stub(body: unknown) {
  const res = await fetch(`${FAKE}/__fake/rpc-stub/analytics`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`rpc-stub failed: ${res.status}`);
}
test.beforeAll(() => stub({ result: PAYLOAD }));

const pressedChips = (page: Page) => page.locator('[role=group][aria-label="Date range"] a[aria-pressed="true"]');

test.describe("access", () => {
  test("anonymous: /analytics and /analytics?range=30 redirect to /login, no analytics content served", async ({ page, request }) => {
    for (const url of ["/analytics", "/analytics?range=30"]) {
      await page.goto(url);
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByRole("group", { name: "Date range" })).toHaveCount(0);
    }
    const res = await request.get("/analytics", { maxRedirects: 0 });
    expect([303, 307, 308]).toContain(res.status());
    const body = await res.text();
    expect(body).not.toContain("Analytics are unavailable");
    expect(body).not.toContain("Date range");
  });

  test("an officer session cookie is refused: /login?e=role, no chips rendered", async ({ page }) => {
    await plant(page.context(), await fakeSession("field.off"));
    await page.goto("/analytics?range=90");
    await expect(page).toHaveURL(`${BASE}/login?e=role`);
    await expect(page.getByRole("group", { name: "Date range" })).toHaveCount(0);
  });

  test("a garbage cookie is treated as anonymous", async ({ page }) => {
    await page.context().addCookies([{ name: COOKIE, value: "base64-not-json", domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
    await page.goto("/analytics");
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe("range parameter", () => {
  test.beforeEach(async ({ page }) => loginAs(page));

  for (const [q, want] of [
    ["", "7"],
    ["?range=7", "7"],
    ["?range=30", "30"],
    ["?range=90", "90"],
    ["?range=8", "7"],
    ["?range=abc", "7"],
    ["?range=-30", "7"],
    ["?range=99999999999999999999999", "7"],
    ["?range=", "7"],
    ["?range=%3Cscript%3E", "7"],
  ] as const) {
    test(`/analytics${q} → exactly the ${want}-day chip is pressed`, async ({ page }) => {
      await page.goto(`/analytics${q}`);
      await expect(pressedChips(page)).toHaveCount(1);
      await expect(pressedChips(page)).toHaveText(`${want} days`);
    });
  }

  test("a repeated param (?range=30&range=90) is an array and falls back to 7", async ({ page }) => {
    await page.goto("/analytics?range=30&range=90");
    await expect(pressedChips(page)).toHaveText("7 days");
  });

  test("chips are keyboard-reachable links; Enter on 90 navigates and presses it", async ({ page }) => {
    await page.goto("/analytics");
    const chip = page.getByRole("button", { name: "90 days" });
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/analytics\?range=90$/);
    await expect(pressedChips(page)).toHaveText("90 days");
    expect(await chip.evaluate((e) => e.tagName)).toBe("A");
  });
});

test.describe("RPC errors", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(() => test.info().project.name !== "desktop", "global stub is shared across projects");
  test.beforeEach(async ({ page }) => loginAs(page));

  for (const message of ["not_admin", "some_unknown_failure at http://127.0.0.1/secret"]) {
    test(`RPC error "${message.split(" ")[0]}": one alert, chips kept, no charts, nothing leaks`, async ({ page }) => {
      try {
        await stub({ error: { message } });
        await page.goto("/analytics?range=30");
        await expect(page.getByRole("alert").filter({ hasText: "Analytics are unavailable" })).toHaveCount(1);
        await expect(page.locator("main svg[role=img]")).toHaveCount(0);
        await expect(pressedChips(page)).toHaveText("30 days");
        const text = (await page.locator("main").innerText()).toLowerCase();
        for (const leak of ["p0001", "not_admin", "unknown_failure", "secret", "bad_input", "pgrst", "127.0.0.1", "rpc", "error:", "karthik"]) expect(text).not.toContain(leak);
      } finally {
        await stub({ result: PAYLOAD });
      }
    });
  }
});

test.describe("layout", () => {
  test.beforeEach(async ({ page }) => loginAs(page));

  test("no style attributes inside main", async ({ page }) => {
    await page.goto("/analytics");
    await expect(page.locator("main [style]")).toHaveCount(0);
  });

  test("chips are at least 44×44 CSS px and stay inside the viewport", async ({ page }) => {
    await page.goto("/analytics");
    const vw = page.viewportSize()!.width;
    for (const r of [7, 30, 90]) {
      const b = (await page.getByRole("button", { name: `${r} days` }).boundingBox())!;
      expect(b.width).toBeGreaterThanOrEqual(44);
      expect(b.height).toBeGreaterThanOrEqual(44);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(vw);
    }
  });

  for (const q of ["", "?range=90", "?range=abc"]) {
    test(`/analytics${q}: no horizontal scroll, axe clean`, async ({ page }, info) => {
      await page.goto(`/analytics${q}`);
      await expect(page.getByRole("heading", { name: "Analytics", level: 1 })).toBeVisible();
      await noHorizontalScroll(page);
      await axeClean(page);
      if (q === "") await shot(page, `analytics-edge-${info.project.name}`);
    });
  }
});
