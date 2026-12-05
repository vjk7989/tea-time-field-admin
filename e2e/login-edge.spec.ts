// T1.5b edge cases in the browser and over HTTP: sessions that change after sign-in (inactive, role change),
// officer / forged / expired / foreign-name cookies, cookie flags, session fixation with a live session,
// enumeration, open redirects through `next`, rate-limit boundaries per username and per IP, logout CSRF and
// replay, two tabs, the service key never reaching the login page, and layout + axe at 375 and 1280.
// Accounts come from e2e/global-setup.ts (edge.*); nothing here reseeds or resets the shared fake.
import { expect, test, type APIResponse, type BrowserContext, type Page, type Response } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import AxeBuilder from "@axe-core/playwright";
import { ADMIN, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;
const BASE = `http://localhost:${process.env.E2E_APP_PORT || 3200}`;
const DOMAIN = "users.field-assist.internal";
const COOKIE = "__Host-fa-auth";
const WRONG = "Wrong username or password.";
const REFUSED = "This account cannot sign in here.";
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}`, "content-type": "application/json" };

type Session = { access_token: string; refresh_token: string; expires_at: number; user: { id: string } };

let ipN = 0;
/** A unique client IP per call (the app keys the IP limit on the right-most X-Forwarded-For entry). */
const freshIp = () => `198.18.${test.info().workerIndex % 250}.${(++ipN % 250) + 1}`;
const withIp = (ctx: BrowserContext, ip = freshIp()) => ctx.setExtraHTTPHeaders({ "x-forwarded-for": ip });

async function fakeSession(username: string): Promise<Session> {
  const r = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: "canary-anon-key", "content-type": "application/json" },
    body: JSON.stringify({ email: `${username}@${DOMAIN}`, password: "password" }),
  });
  expect(r.status).toBe(200);
  return (await r.json()) as Session;
}
const encode = (s: unknown) => `base64-${Buffer.from(JSON.stringify(s)).toString("base64url")}`;
const decode = (v: string) => JSON.parse(Buffer.from(v.replace(/^base64-/, ""), "base64url").toString("utf8")) as Session;
const plant = (ctx: BrowserContext, value: string, name = COOKIE) =>
  ctx.addCookies([{ name, value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
const authCookies = (ctx: BrowserContext) => ctx.cookies().then((c) => c.filter((x) => x.name.startsWith(COOKIE)));
const sessionOf = async (ctx: BrowserContext) =>
  decode(
    (await authCookies(ctx))
      .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
      .map((c) => c.value)
      .join(""),
  );
const goTrueUser = (token: string) => fetch(`${FAKE}/auth/v1/user`, { headers: { apikey: "canary-anon-key", authorization: `Bearer ${token}` } });

/** Fills and submits the form; resolves with the Server Action response. */
async function submit(page: Page, username: string, password: string): Promise<Response> {
  await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled(); // previous action settled
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  const res = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/login");
  await page.getByRole("button", { name: "Sign in" }).click();
  return res;
}
async function signIn(page: Page, username: string) {
  await page.goto("/login");
  await submit(page, username, "password");
  await page.waitForURL((u) => u.pathname !== "/login");
}
async function expectShell(page: Page) {
  await page.goto("/");
  await expect(page).toHaveURL(`${BASE}/`);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}
/** As helpers.axeClean, but the failure names the offending nodes. */
async function axeClean(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")} ${n.failureSummary ?? ""}`).join(" | ")}`)).toEqual([]);
}
const alert = (page: Page) => page.locator("p[role=alert]");
/** A failed submit: waits for the alert and for React's post-action form reset (else a later fill is wiped). */
async function failWith(page: Page, username: string, password: string, text: string | RegExp) {
  await submit(page, username, password);
  await expect(alert(page)).toHaveText(text);
  await expect(page.getByLabel("Password")).toHaveValue("");
}

// ------------------------------------------------------------------------------------------------ layout (both projects)
test.describe("layout and axe at 375 and 1280", () => {
  test("/login: card ≤ 420 px and centred at 1280, full width at 375, no sideways scroll, axe clean (also with an error)", async ({ page }) => {
    await withIp(page.context());
    await page.goto("/login");
    const width = page.viewportSize()!.width;
    const main = (await page.locator("main").boundingBox())!;
    if (width >= 1280) {
      expect(main.width).toBeLessThanOrEqual(420);
      expect(Math.abs(main.x + main.width / 2 - width / 2)).toBeLessThanOrEqual(2);
    } else {
      expect(width).toBe(375);
      expect(main.width).toBeGreaterThanOrEqual(width - 1);
      const u = (await page.getByLabel("Username").boundingBox())!;
      const p = (await page.getByLabel("Password").boundingBox())!;
      expect(p.y).toBeGreaterThan(u.y + u.height - 1); // single column: stacked, not side by side
    }
    const btn = (await page.getByRole("button", { name: "Sign in" }).boundingBox())!;
    expect(btn.height).toBeGreaterThanOrEqual(44);
    await noHorizontalScroll(page);
    await axeClean(page);
    await submit(page, `ghost.${test.info().project.name}`, "nope");
    await expect(alert(page)).toHaveText(WRONG);
    await noHorizontalScroll(page);
    await axeClean(page);
    await page.goto("/login?e=inactive");
    await expect(alert(page)).toHaveText(REFUSED);
    await axeClean(page);
  });

  test("signed-in shell: no sideways scroll, Sign out reachable, axe clean", async ({ page }) => {
    await withIp(page.context());
    await signIn(page, "edge.shell");
    await expectShell(page);
    await noHorizontalScroll(page);
    await axeClean(page);
    await shot(page, "shell-signed-in");
  });

  test("the login page and its scripts never reference the service-role key; the browser never calls Supabase", async ({ page, request }) => {
    const hosts = new Set<string>();
    page.on("request", (r) => hosts.add(new URL(r.url()).host));
    await page.goto("/login");
    await page.waitForLoadState("networkidle");
    expect([...hosts]).toEqual([new URL(BASE).host]);
    const html = await (await request.get("/login")).text();
    const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]!);
    expect(srcs.length).toBeGreaterThan(0);
    for (const body of [html, ...(await Promise.all(srcs.map(async (s) => (await request.get(s)).text())))]) {
      expect(body).not.toContain(FAKE_SERVICE_KEY);
      expect(body).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
      expect(body).not.toMatch(/service_role/);
    }
  });

  test("anonymous odd spellings of admin paths never render the shell or a 5xx", async ({ page }) => {
    for (const p of ["/%65mployees", "/EMPLOYEES", "/employees/", "/employees%2F", "/employees;x", "/./employees", "/%2Femployees", "/employees/..%2F"]) {
      const res = await page.goto(p);
      expect(res!.status(), p).toBeLessThan(500);
      await expect(page.getByRole("button", { name: "Sign out" }), p).toHaveCount(0);
    }
  });

  test("anonymous /api/* is 401 JSON with CSP; /api-like page paths are not", async ({ request }) => {
    for (const p of ["/api", "/api/x", "/api/x/y?z=1"]) {
      const r = await request.get(p, { maxRedirects: 0 });
      expect(r.status(), p).toBe(401);
      expect(await r.json()).toEqual({ error: "unauthorized" });
      expect(r.headers()["content-security-policy"]).toContain("default-src 'none'");
    }
    const r = await request.get("/apix", { maxRedirects: 0 });
    expect(r.status()).toBe(404);
  });

  test("redirects use PUBLIC_ORIGIN even when X-Forwarded-Host is spoofed", async ({ request }) => {
    const r = await request.get("/employees", { headers: { "x-forwarded-host": "evil.example" }, maxRedirects: 0 });
    expect(r.status()).toBe(307);
    const loc = r.headers().location ?? "";
    expect(loc).not.toContain("evil.example");
    expect([`${BASE}/login?next=%2Femployees`, "/login?next=%2Femployees"]).toContain(loc); // relative is same-origin
  });

  test("next: anything but an exact allow-listed path renders as / in the form", async ({ page }) => {
    for (const next of [
      "%2F%2Fevil.com",
      "/\\evil.com",
      "\\\\evil.com",
      "/%5Cevil.com",
      "/ /evil.com",
      " /routes",
      "/routes ",
      "/routes\t",
      "/routes?x=1",
      "/routes#x",
      "／／evil.com",
      "/ｒoutes",
      "。evil.com",
      "https:evil.com",
      "/%2e%2e/evil",
      "/routes/../..//evil.com",
    ]) {
      await page.goto(`/login?next=${encodeURIComponent(next)}`);
      await expect(page.locator('input[name="next"]'), next).toHaveValue("/");
    }
    await page.goto("/login?next=%2Fvisits&next=%2F%2Fevil.com"); // duplicated param: an array is never trusted
    await expect(page.locator('input[name="next"]')).toHaveValue("/");
    await page.goto("/login?next=%2Fvisits");
    await expect(page.locator('input[name="next"]')).toHaveValue("/visits");
  });
});

// ------------------------------------------------------------------------------------------------ stateful (desktop)
test.describe("sessions and attacks (desktop only: accounts are mutated)", () => {
  test.beforeEach(async ({ context }, info) => {
    test.skip(info.project.name !== "desktop", "stateful: one project");
    await withIp(context);
  });

  test("an admin deactivated while signed in: next page load signs out and redirects to /login?e=inactive", async ({ page }) => {
    await signIn(page, "edge.inact");
    await expectShell(page);
    const token = (await sessionOf(page.context())).access_token;
    const id = (await sessionOf(page.context())).user.id;
    const p = await fetch(`${FAKE}/rest/v1/profiles?id=eq.${id}`, { method: "PATCH", headers: svc, body: JSON.stringify({ active: false }) });
    expect(p.status).toBe(204);
    const res = await page.goto("/");
    expect(res!.status()).toBeLessThan(500);
    await expect(page).toHaveURL(`${BASE}/login?e=inactive`);
    await expect(alert(page)).toHaveText(REFUSED);
    expect((await goTrueUser(token)).status).toBeGreaterThanOrEqual(401); // revoked at GoTrue
    await page.goto("/");
    await expect(page).toHaveURL(`${BASE}/login`);
  });

  test("an admin whose role changes to officer while signed in: redirected to /login?e=role with no auth cookie left", async ({ page }) => {
    await signIn(page, "edge.role");
    await expectShell(page);
    const { user, access_token } = await sessionOf(page.context());
    const put = await fetch(`${FAKE}/auth/v1/admin/users/${user.id}`, { method: "PUT", headers: svc, body: JSON.stringify({ app_metadata: { role: "officer" } }) });
    expect(put.status).toBe(200);
    await page.goto("/");
    await expect(page).toHaveURL(`${BASE}/login?e=role`);
    await expect(alert(page)).toHaveText(REFUSED);
    expect(await authCookies(page.context())).toEqual([]);
    expect((await goTrueUser(access_token)).status).toBeGreaterThanOrEqual(401);
  });

  test("an officer session cookie (field-style login) on admin pages: /login?e=role, cookie cleared, session revoked", async ({ page }) => {
    const s = await fakeSession("field.off");
    await plant(page.context(), encode(s));
    await page.goto("/employees");
    await expect(page).toHaveURL(`${BASE}/login?e=role`);
    expect(await authCookies(page.context())).toEqual([]);
    expect((await goTrueUser(s.access_token)).status).toBeGreaterThanOrEqual(401);
  });

  test("an officer session cookie on /login shows the form (not bounced home)", async ({ page }) => {
    await plant(page.context(), encode(await fakeSession("field.off")));
    const res = await page.goto("/login");
    expect(res!.status()).toBe(200);
    await expect(page).toHaveURL(`${BASE}/login`);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  });

  test("an admin session under the field app's cookie name (__Host-ff-auth) is ignored", async ({ page }) => {
    await plant(page.context(), encode(await fakeSession(ADMIN)), "__Host-ff-auth");
    await page.goto("/");
    await expect(page).toHaveURL(`${BASE}/login`);
  });

  test("a forged JWT (officer token re-labelled admin, signature kept) → /login?next=…, not the shell", async ({ page }) => {
    const s = await fakeSession("field.off");
    const [h, p, sig] = s.access_token.split(".");
    const body = JSON.parse(Buffer.from(p!, "base64url").toString());
    body.app_metadata = { role: "admin" };
    await plant(page.context(), encode({ ...s, access_token: `${h}.${Buffer.from(JSON.stringify(body)).toString("base64url")}.${sig}` }));
    const res = await page.goto("/routes");
    expect(res!.status()).toBeLessThan(500);
    await expect(page).toHaveURL(`${BASE}/login?next=%2Froutes`);
  });

  test("an expired JWT with a dead refresh token → clean /login, not a 500", async ({ page }) => {
    const s = await fakeSession(ADMIN);
    await plant(page.context(), encode({ ...s, expires_at: Math.floor(Date.now() / 1000) - 120, refresh_token: "dead-refresh" }));
    const res = await page.goto("/");
    expect(res!.status()).toBeLessThan(500);
    await expect(page).toHaveURL(`${BASE}/login`);
  });

  test("an expired JWT with a live refresh token is refreshed transparently with a new cookie", async ({ page }) => {
    const s = await fakeSession(ADMIN);
    await plant(page.context(), encode({ ...s, expires_at: Math.floor(Date.now() / 1000) - 120 }));
    await expectShell(page);
    const now = await sessionOf(page.context());
    expect(now.refresh_token).not.toBe(s.refresh_token);
  });

  test("cookie flags on the wire: __Host-fa-auth*, HttpOnly, Secure, SameSite=Lax, Path=/, no Domain; logout deletes with the same", async ({ page }) => {
    await page.goto("/login");
    const res = await submit(page, "edge.flags", "password");
    const set = (await res.headersArray()).filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
    const auth = set.filter((v) => v.startsWith(COOKIE));
    expect(auth.length).toBeGreaterThan(0);
    for (const raw of auth) {
      expect(raw).toMatch(/;\s*HttpOnly/i);
      expect(raw).toMatch(/;\s*Secure/i);
      expect(raw).toMatch(/;\s*SameSite=Lax/i);
      expect(raw).toMatch(/;\s*Path=\/(;|$)/i);
      expect(raw).not.toMatch(/;\s*Domain=/i);
    }
    for (const c of await authCookies(page.context())) expect(c.domain).toBe("localhost"); // host-only
    await page.waitForURL(`${BASE}/`);
    const out = page.waitForResponse((r) => r.request().method() === "POST" && !!r.request().headers()["next-action"]);
    await page.getByRole("button", { name: "Sign out" }).click();
    const del = (await (await out).headersArray()).filter((h) => h.name.toLowerCase() === "set-cookie" && h.value.startsWith(COOKIE)).map((h) => h.value);
    expect(del.length).toBeGreaterThan(0);
    for (const raw of del) {
      expect(raw).toMatch(/;\s*Secure/i);
      expect(raw).toMatch(/;\s*Path=\/(;|$)/i);
    }
    await expect(page).toHaveURL(`${BASE}/login`);
    expect(await authCookies(page.context())).toEqual([]);
  });

  test("session fixation: an attacker's live admin session (plus a stray chunk) planted before sign-in is replaced by the victim's", async ({ page }) => {
    const mallory = await fakeSession("edge.mallory");
    const victimId = (await fakeSession("edge.victim")).user.id;
    await page.goto("/login");
    await plant(page.context(), encode(mallory));
    await plant(page.context(), "stray", `${COOKIE}.1`);
    await submit(page, "edge.victim", "password");
    await page.waitForURL(`${BASE}/`);
    const values = (await authCookies(page.context())).map((c) => c.value);
    expect(values).not.toContain("stray");
    expect(values).not.toContain(encode(mallory));
    expect((await sessionOf(page.context())).user.id).toBe(victimId);
    expect(victimId).not.toBe(mallory.user.id);
  });

  test("enumeration: wrong password, unknown user and malformed name give the same status, action payload and alert", async ({ page }) => {
    const seen: { status: number; body: string; alert: string }[] = [];
    for (const u of ["edge.enum", "nobody.at.all", "ab"]) {
      await page.goto("/login");
      const r = await submit(page, u, "wrong-pass-1");
      await expect(alert(page)).toHaveText(WRONG);
      seen.push({ status: r.status(), body: await r.text(), alert: await alert(page).evaluate((e) => e.outerHTML) });
      expect(await page.content()).not.toContain("wrong-pass-1");
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  test("open redirect: a tampered hidden next (//evil.com, backslash, whitespace) still lands on /", async ({ browser }) => {
    for (const next of ["//evil.com", "/\\evil.com", " /routes", "/routes?x=1", "https://evil.com"]) {
      const ctx = await browser.newContext({ baseURL: BASE });
      await withIp(ctx);
      const page = await ctx.newPage();
      await page.goto("/login?next=%2Froutes");
      await page.getByLabel("Username").fill("edge.shell");
      await page.getByLabel("Password").fill("password");
      // tamper after typing: a re-render would restore React's controlled value
      await page.locator('input[name="next"]').evaluate((el, v) => ((el as HTMLInputElement).value = v), next);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL((u) => u.pathname !== "/login");
      expect(page.url(), next).toBe(`${BASE}/`);
      await ctx.close();
    }
    const ctx = await browser.newContext({ baseURL: BASE });
    await withIp(ctx);
    const page = await ctx.newPage();
    await page.goto("/login?next=%2Fvisits");
    await submit(page, "edge.shell", "password");
    await page.waitForURL((u) => u.pathname !== "/login");
    expect(page.url()).toBe(`${BASE}/visits`);
    await ctx.close();
  });

  test("username limit (username + IP): 5th failure is still 'wrong', 6th from the same IP is blocked even with the right password", async ({ page }) => {
    await withIp(page.context()); // one IP for the whole test
    await page.goto("/login");
    for (let i = 0; i < 5; i++) {
      await failWith(page, "edge.rl1", `bad-${i}`, WRONG);
    }
    await submit(page, "EDGE.RL1", "password");
    await expect(alert(page)).toHaveText("Too many attempts, try again in 10 min");
    await expect(page).toHaveURL(/\/login$/);
    expect(await authCookies(page.context())).toEqual([]);
  });

  test("username limit (username + IP): after the lockout, the right password from a different IP signs in", async ({ page, browser }) => {
    await withIp(page.context());
    await page.goto("/login");
    for (let i = 0; i < 5; i++) {
      await failWith(page, "edge.rl3", `bad-${i}`, WRONG);
    }
    await submit(page, "edge.rl3", "password");
    await expect(alert(page)).toHaveText("Too many attempts, try again in 10 min");
    const ctx = await browser.newContext({ baseURL: BASE });
    await withIp(ctx);
    const other = await ctx.newPage();
    await signIn(other, "edge.rl3");
    await expect(other).toHaveURL(`${BASE}/`);
    await ctx.close();
  });

  test("username limit: 4 failures then the right password signs in", async ({ page }) => {
    await page.goto("/login");
    for (let i = 0; i < 4; i++) {
      await failWith(page, "edge.rl2", `bad-${i}`, WRONG);
    }
    await submit(page, "edge.rl2", "password");
    await page.waitForURL(`${BASE}/`);
  });

  test("IP limit: 20 failures pass as 'wrong', the 21st blocks a correct login; another IP still signs in", async ({ page, browser }) => {
    test.setTimeout(120_000);
    const ip = freshIp();
    await withIp(page.context(), ip);
    await page.goto("/login");
    for (let i = 0; i < 20; i++) {
      await failWith(page, `ghost.ip${i}`, "x", WRONG);
    }
    await submit(page, "edge.ipok", "password");
    await expect(alert(page)).toHaveText(/^Too many attempts, try again in \d+ min$/);
    const ctx = await browser.newContext({ baseURL: BASE });
    await withIp(ctx);
    const other = await ctx.newPage();
    await signIn(other, "edge.ipok");
    await expect(other).toHaveURL(`${BASE}/`);
    await ctx.close();
  });

  test("logout CSRF: Origin missing, null, foreign, or sec-fetch-site cross-site is refused; same-origin works; old cookie replay → /login", async ({ page }) => {
    await signIn(page, "edge.csrf");
    await expectShell(page);
    const oldCookies = await authCookies(page.context());

    let captured: { url: string; headers: Record<string, string>; body: Buffer } | undefined;
    await page.route("**/*", async (route) => {
      const r = route.request();
      if (r.method() === "POST" && r.headers()["next-action"]) {
        captured = { url: r.url(), headers: r.headers(), body: r.postDataBuffer() ?? Buffer.alloc(0) };
        await route.abort();
      } else await route.continue();
    });
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => !!captured).toBe(true);
    await page.unrouteAll({ behavior: "ignoreErrors" });

    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(captured!.headers)) if (!["origin", "cookie", "content-length", "host", "referer"].includes(k) && !k.startsWith("sec-fetch")) base[k] = v;
    const replay = (extra: Record<string, string>): Promise<APIResponse> =>
      page.request.fetch(captured!.url, { method: "POST", headers: { ...base, ...extra }, data: captured!.body, maxRedirects: 0 });

    for (const extra of [{}, { origin: "null" }, { origin: "http://evil.example" }, { origin: `${BASE}.evil.example` }, { origin: BASE, "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
      const r = await replay(extra);
      const label = JSON.stringify(extra);
      expect(r.status(), label).not.toBe(303);
      expect(r.headers()["x-action-redirect"] ?? "", label).not.toContain("/login");
      const cleared = r.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && h.value.startsWith(COOKIE));
      expect(cleared, label).toEqual([]);
      expect(await authCookies(page.context()), label).not.toEqual([]);
      await expectShell(page); // still signed in
    }

    const ok = await replay({ origin: BASE, "sec-fetch-site": "same-origin" });
    expect(ok.status()).toBeLessThan(500);
    expect(await authCookies(page.context())).toEqual([]);
    await page.goto("/");
    await expect(page).toHaveURL(`${BASE}/login`);

    await page.context().addCookies(oldCookies); // replay the pre-logout cookie
    await page.goto("/employees");
    await expect(page).toHaveURL(`${BASE}/login?next=%2Femployees`);
  });

  test("two tabs: tab A signs out, then tab B's stale Sign out still lands on /login without an error", async ({ context }) => {
    const a = await context.newPage();
    await signIn(a, "edge.tabs");
    const b = await context.newPage();
    await expectShell(b);
    await a.getByRole("button", { name: "Sign out" }).click();
    await expect(a).toHaveURL(`${BASE}/login`);
    await b.getByRole("button", { name: "Sign out" }).click();
    await expect(b).toHaveURL(`${BASE}/login`);
    await expect(b.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await b.goto("/");
    await expect(b).toHaveURL(`${BASE}/login`);
  });
});
