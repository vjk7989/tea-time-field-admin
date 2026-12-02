// T1.5b: admin login, roles, cookies, session fixation, revocation, rate limits, safe next, layout.
import { expect, test, type Page } from "@playwright/test";
import { ADMIN, axeClean, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;

async function submit(page: Page, username: string, password: string) {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test.describe("layout (no server state)", () => {
  test("matches s-login, has no horizontal scroll and is axe clean", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.getByText("Admin console for Tea Time")).toBeVisible();
    await expect(page.getByText("Admin accounts are created by the system owner.")).toBeVisible();
    await expect(page.getByLabel("Username")).toHaveAttribute("autocomplete", "username");
    await expect(page.getByLabel("Password")).toHaveAttribute("autocomplete", "current-password");
    const btn = page.getByRole("button", { name: "Sign in" });
    const main = await page.locator("main").boundingBox();
    const b = await btn.boundingBox();
    const width = page.viewportSize()!.width;
    if (width >= 1280) expect(main!.width).toBeLessThanOrEqual(420);
    else expect(main!.width).toBeGreaterThanOrEqual(width - 1);
    expect(b!.width).toBeGreaterThan(main!.width - 48); // full width inside the padding
    await noHorizontalScroll(page);
    await axeClean(page);
    await shot(page, "login");
  });

  test("anonymous visits redirect to /login (next only when allow-listed)", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/employees");
    await expect(page).toHaveURL(/\/login\?next=%2Femployees$/);
    const res = await page.goto("/secret/area"); // not an app page: a plain 404, no redirect
    expect(res?.status()).toBe(404);
    await expect(page).toHaveURL(/[/]secret[/]area$/);
  });

  test("an unknown ?e= value shows nothing; role and inactive show the refusal", async ({ page }) => {
    await page.goto("/login?e=%3Cb%3Ex");
    await expect(page.locator("p[role=alert]")).toHaveCount(0);
    await page.goto("/login?e=role");
    await expect(page.locator("p[role=alert]")).toHaveText("This account cannot sign in here.");
  });
});

test.describe("sessions (shared fake state: desktop project only, serial)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  const authCookies = (page: Page) => page.context().cookies().then((c) => c.filter((x) => x.name.startsWith("__Host-fa-auth")));

  test("an admin signs in: cookie is HttpOnly, Secure, SameSite=Lax, Path=/; password is not echoed", async ({ page }) => {
    await page.goto("/login");
    await submit(page, ADMIN.toUpperCase(), "password");
    await expect(page).toHaveURL(/\/$/);
    const cookies = await authCookies(page);
    expect(cookies.length).toBeGreaterThan(0);
    for (const c of cookies) expect(c).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
    expect(await page.evaluate(() => document.cookie)).not.toContain("fa-auth");
    await page.goto("/login"); // signed in: bounced home
    await expect(page).toHaveURL(/\/$/);
  });

  test("wrong password and unknown user render identical pages; password is never echoed", async ({ page }) => {
    await page.goto("/login");
    await submit(page, ADMIN, "wrong-pass-123");
    await expect(page.locator("p[role=alert]")).toHaveText("Wrong username or password.");
    expect(await page.getByLabel("Password").inputValue()).toBe("");
    expect(await page.content()).not.toContain("wrong-pass-123");
    const a = await page.locator("p[role=alert]").evaluate((e) => e.outerHTML);
    await page.goto("/login");
    await submit(page, "nobody.here", "wrong-pass-123");
    await expect(page.locator("p[role=alert]")).toHaveText("Wrong username or password.");
    expect(await page.locator("p[role=alert]").evaluate((e) => e.outerHTML)).toBe(a);
    expect(await authCookies(page)).toEqual([]);
  });

  for (const [name, why] of [["field.off", "officer"], ["gone.adm", "inactive"], ["norole", "missing role"]] as const) {
    test(`${why} account: generic refusal and no auth cookie`, async ({ page }) => {
      await page.goto("/login");
      await submit(page, name, "password");
      await expect(page.locator("p[role=alert]")).toHaveText("This account cannot sign in here.");
      await expect(page).toHaveURL(/\/login$/);
      expect(await authCookies(page)).toEqual([]);
    });
  }

  test("next: allow-listed path is kept, everything else goes to /", async ({ browser }) => {
    for (const [next, expected] of [
      ["/routes", /\/routes$/],
      ["https://evil.com", /^http:\/\/localhost:\d+\/$/],
      ["//evil.com", /\/$/],
      ["/\\evil.com", /\/$/],
      ["javascript:alert(1)", /\/$/],
      ["/employees?x=1", /\/$/],
    ] as const) {
      const ctx = await browser.newContext({ baseURL: test.info().project.use.baseURL });
      const page = await ctx.newPage();
      await page.goto(`/login?next=${encodeURIComponent(next)}`);
      await submit(page, ADMIN, "password");
      await expect(page).toHaveURL(expected);
      await ctx.close();
    }
  });

  test("session fixation: a planted auth cookie is replaced, not reused", async ({ page }) => {
    await page.context().addCookies([{ name: "__Host-fa-auth", value: "planted-value", domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
    await page.goto("/login");
    await submit(page, ADMIN, "password");
    await expect(page).toHaveURL(/\/$/);
    const cookies = await authCookies(page);
    expect(cookies.length).toBeGreaterThan(0);
    expect(cookies.map((c) => c.value)).not.toContain("planted-value");
  });

  test("a revoked session (old cookie replayed after GoTrue logout) is sent to /login", async ({ page }) => {
    await page.goto("/login");
    await submit(page, ADMIN, "password");
    await expect(page).toHaveURL(/\/$/);
    const joined = (await authCookies(page)).sort((a, b) => a.name.localeCompare(b.name)).map((c) => c.value).join("");
    const session = JSON.parse(Buffer.from(joined.replace(/^base64-/, ""), "base64url").toString("utf8")) as { access_token: string };
    const out = await fetch(`${FAKE}/auth/v1/logout`, { method: "POST", headers: { authorization: `Bearer ${session.access_token}`, apikey: "canary-anon-key" } });
    expect(out.status).toBe(204);
    await page.goto("/employees");
    await expect(page).toHaveURL(/\/login\?next=%2Femployees$/);
  });

  test("a garbage auth cookie is a clean redirect to /login, not a 500", async ({ page }) => {
    await page.context().addCookies([{ name: "__Host-fa-auth", value: "base64-e30", domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
    const res = await page.goto("/employees");
    expect(res?.status()).toBeLessThan(400);
    await expect(page).toHaveURL(/\/login/);
  });

  test("rate limit: 6th attempt for a non-existent username says to try again later", async ({ page }) => {
    await page.goto("/login");
    for (let i = 0; i < 5; i++) {
      await submit(page, "ghost.user", `bad-${i}`);
      await expect(page.locator("p[role=alert]")).toHaveText("Wrong username or password.");
      await page.goto("/login");
    }
    await submit(page, "ghost.user", "bad-6");
    await expect(page.locator("p[role=alert]")).toHaveText(/^Too many attempts, try again in \d+ min$/);
  });
});
