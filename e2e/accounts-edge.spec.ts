// T1.6 edge cases in the browser and over HTTP: direct Server Action POSTs from an anonymous caller, an officer
// cookie and a deactivated admin; Origin (CSRF) replays; IDOR ids; escaped name/HQ; announced form errors; focus
// after a toggle; the password never in the HTML or the action response; the create rate limit; the GoTrue
// sign-in effect of deactivate/reactivate; layout + axe at 375 and 1280.
// Sessions are planted as cookies from the fake GoTrue (no UI logins, so the shared login IP limit is untouched).
// Accounts come from e2e/global-setup.ts (acc.*); nothing here reseeds or resets the shared fake.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;
const BASE = `http://localhost:${process.env.E2E_APP_PORT || 3200}`;
const DOMAIN = "users.field-assist.internal";
const COOKIE = "__Host-fa-auth";
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };
const idOf = (i: number) => `00000000-0000-4000-8000-0000000ac0${String(i).padStart(2, "0")}`;
const ID = {
  adm: idOf(0),
  rl: idOf(1),
  csrf: idOf(2),
  goneadm: idOf(3),
  xss: idOf(4),
  focus: idOf(5),
  login: idOf(6),
  target: idOf(7),
  offck: idOf(8),
  reset: idOf(9),
  pwleak: idOf(10),
  asha: "00000000-0000-4000-8000-000000000001",
};

// ------------------------------------------------------------------------------------------------ harness
async function fakeSignIn(username: string, password = "password") {
  const r = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: "canary-anon-key", "content-type": "application/json" },
    body: JSON.stringify({ email: `${username}@${DOMAIN}`, password }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
async function plantSession(ctx: BrowserContext, username: string) {
  const s = await fakeSignIn(username);
  expect(s.status, username).toBe(200);
  await ctx.addCookies([{ name: COOKIE, value: `base64-${Buffer.from(JSON.stringify(s.body)).toString("base64url")}`, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
}
async function profileRow(id: string) {
  const r = await fetch(`${FAKE}/rest/v1/profiles?id=eq.${id}&select=id,username,active,role`, { headers: svc });
  return ((await r.json()) as { active: boolean; username: string }[])[0];
}
async function profileByName(username: string) {
  const r = await fetch(`${FAKE}/rest/v1/profiles?username=eq.${encodeURIComponent(username)}&select=id`, { headers: svc });
  return (await r.json()) as unknown[];
}
async function openEmployees(page: Page, admin: string) {
  await plantSession(page.context(), admin);
  await page.goto("/employees");
  await expect(page.getByRole("heading", { level: 1, name: "Employees" })).toBeVisible();
}
const row = (page: Page, username: string) => page.locator("tr").filter({ has: page.getByText(username, { exact: true }) });
/** "Add officer" opens the form in a Sheet; while it is open the rest of the page is inert (close it with Escape). */
const openForm = (page: Page) => page.getByRole("button", { name: "Add officer" }).click();
const closeForm = (page: Page) => page.keyboard.press("Escape");
/** The per-row actions live in a Sheet behind the row's Manage button; returns the open dialog. */
async function manage(page: Page, r: ReturnType<Page["locator"]>) {
  await r.getByRole("button", { name: /Manage/ }).click();
  return page.getByRole("dialog");
}
async function axeClean(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
}

type Captured = { url: string; headers: Record<string, string>; body: Buffer };
/** Clicks through the UI but aborts the Server Action POST, returning it for replay (nothing reaches the server). */
async function captureAction(page: Page, trigger: () => Promise<void>): Promise<Captured> {
  let captured: Captured | undefined;
  await page.route("**/*", async (route) => {
    const r = route.request();
    if (r.method() === "POST" && r.headers()["next-action"] && !captured) {
      captured = { url: r.url(), headers: r.headers(), body: r.postDataBuffer() ?? Buffer.alloc(0) };
      await route.abort();
    } else await route.continue();
  });
  await trigger();
  await expect.poll(() => !!captured).toBe(true);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.goto("/employees"); // the aborted action leaves the page on the error boundary (see the network-failure test)
  return captured!;
}
const STRIP = ["origin", "cookie", "content-length", "host", "referer"];
function replay(req: APIRequestContext, c: Captured, extra: Record<string, string> = { origin: BASE }, body: Buffer | string = c.body) {
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.headers)) if (!STRIP.includes(k) && !k.startsWith("sec-fetch")) h[k] = v;
  return req.fetch(c.url, { method: "POST", headers: { ...h, ...extra }, data: body, maxRedirects: 0 });
}
async function expectOfficerUntouched(id: string, username: string) {
  expect((await profileRow(id))?.active, `${username} profile active`).toBe(true);
  const s = await fakeSignIn(username);
  expect(s.status, `${username} can still sign in with the original password`).toBe(200);
}

// ------------------------------------------------------------------------------------------------ layout (both projects)
test.describe("layout, escaping and announcements (375 and 1280)", () => {
  test("employees page: no horizontal scroll, axe clean, every field and row control labelled", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    await noHorizontalScroll(page);
    await axeClean(page);
    const r = row(page, "acc.focus");
    const md = await manage(page, r);
    await expect(md.getByRole("button", { name: /Deactivate acc\.focus/ })).toBeVisible();
    await expect(md.getByLabel("New password for acc.focus")).toHaveAttribute("type", "password");
    await axeClean(page);
    await closeForm(page);
    await openForm(page);
    await axeClean(page);
    for (const input of await page.locator("main input, [role=dialog] input").all()) {
      const id = await input.getAttribute("id");
      expect(id).toBeTruthy();
      await expect(page.locator(`label[for="${id}"]`)).toHaveCount(1);
    }
    const width = page.viewportSize()!.width;
    const name = await page.getByLabel("Full name").boundingBox();
    const user = await page.getByLabel("Username").boundingBox();
    if (width >= 1280) expect(Math.abs(name!.y - (await page.getByLabel("HQ").boundingBox())!.y)).toBeLessThan(2);
    else expect(user!.x).toBeCloseTo(name!.x, 0); // one column: all fields share a left edge
    for (const b of await page.locator("main button").all()) {
      const box = await b.boundingBox();
      if (box && width < 900) expect(box.height, await b.innerText()).toBeGreaterThanOrEqual(24);
    }
    await shot(page, "employees-edge");
  });

  test("HTML in an officer's name and HQ renders as text and never executes", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    const r = row(page, "acc.xss");
    await expect(r.getByText('<img src=x onerror="window.__xss=1">', { exact: true })).toBeVisible();
    await expect(r.getByText("<script>window.__xss=2</script>", { exact: true })).toBeVisible();
    expect(await r.locator("img, script").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  });

  test("a server-side validation error is announced in a role=alert inside the form; the password is not echoed", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    const pw = "Echo-check-pw-1";
    await openForm(page);
    await page.getByLabel("Full name").fill("Some Body");
    await page.getByLabel("Username").fill("bad name!"); // no client-side pattern: the server rejects it
    await page.getByLabel("Temporary password").fill(pw);
    const res = page.waitForResponse((r) => r.request().method() === "POST" && !!r.request().headers()["next-action"]);
    await page.getByRole("button", { name: "Create" }).click();
    const body = await (await res).text();
    const alert = page.locator("form").getByRole("alert");
    await expect(alert).toHaveText("Username must be 3 to 30 characters: a-z, 0-9, _ or .");
    expect(body).not.toContain(pw);
    expect(await page.content()).not.toContain(pw);
    expect(await profileByName("bad name!")).toEqual([]);
  });

  test("a password over 72 UTF-8 bytes (36 × é + a) is refused by the server with an alert", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    await openForm(page);
    await page.getByLabel("Full name").fill("Multi Byte");
    await page.getByLabel("Username").fill("acc.mbyte.no");
    await page.getByLabel("Temporary password").fill(`${"é".repeat(36)}a`); // 37 chars: passes maxLength=72 in the browser
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.locator("form").getByRole("alert")).toHaveText("Password must be 10 to 72 characters.");
    expect(await profileByName("acc.mbyte.no")).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ stateful (desktop only)
test.describe("stateful edges (desktop project only)", () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  test("authorization: anonymous, officer-cookie and deactivated-admin replays of all three actions change nothing", async ({ page, browser, playwright }) => {
    await openEmployees(page, "acc.adm");
    const target = row(page, "acc.target");
    const toggle = await captureAction(page, async () => (await manage(page, target)).getByRole("button", { name: /Deactivate/ }).click());
    const md = await manage(page, target);
    await md.getByLabel(/New password for acc.target/).fill("Hijack-pass-123");
    const reset = await captureAction(page, () => md.getByRole("button", { name: "Reset password" }).click());
    await openForm(page);
    await page.getByLabel("Full name").fill("Ghost");
    await page.getByLabel("Username").fill("acc.ghost");
    await page.getByLabel("Temporary password").fill("Ghost-pass-123");
    const create = await captureAction(page, () => page.getByRole("button", { name: "Create" }).click());

    const anon = await playwright.request.newContext({ baseURL: BASE });
    const officerCtx = await browser.newContext();
    await plantSession(officerCtx, "acc.offck");
    const goneCtx = await browser.newContext();
    await plantSession(goneCtx, "acc.goneadm");
    try {
      for (const [who, req] of [
        ["anonymous", anon],
        ["officer cookie", officerCtx.request],
        ["deactivated admin", goneCtx.request],
      ] as const) {
        for (const c of [toggle, reset, create]) {
          const r = await replay(req, c);
          const text = await r.text();
          expect(text, who).not.toContain('"ok":true');
          expect(text, who).not.toContain("Officer acc.ghost created");
        }
      }
    } finally {
      await anon.dispose();
      await officerCtx.close();
      await goneCtx.close();
    }
    await expectOfficerUntouched(ID.target, "acc.target");
    expect((await fakeSignIn("acc.target", "Hijack-pass-123")).status).toBe(400);
    expect(await profileByName("acc.ghost")).toEqual([]);
  });

  test("CSRF: Origin missing, null, foreign, suffix-extended or cross-site with an admin cookie changes nothing", async ({ page }) => {
    await openEmployees(page, "acc.csrf");
    const target = row(page, "acc.target");
    const toggle = await captureAction(page, async () => (await manage(page, target)).getByRole("button", { name: /Deactivate/ }).click());
    const md = await manage(page, target);
    await md.getByLabel(/New password for acc.target/).fill("Csrf-pass-1234");
    const reset = await captureAction(page, () => md.getByRole("button", { name: "Reset password" }).click());
    for (const extra of [{}, { origin: "null" }, { origin: "http://evil.example" }, { origin: `${BASE}.evil.example` }, { origin: BASE, "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
      for (const c of [toggle, reset]) {
        const r = await replay(page.request, c, extra);
        expect(await r.text(), JSON.stringify(extra)).not.toContain('"ok":true');
      }
    }
    await expectOfficerUntouched(ID.target, "acc.target");
    expect((await fakeSignIn("acc.target", "Csrf-pass-1234")).status).toBe(400);
  });

  test("IDOR: own id, own id uppercased, another admin, a deactivated admin and a non-UUID are Not found", async ({ page }) => {
    await openEmployees(page, "acc.csrf");
    const toggle = await captureAction(page, async () => (await manage(page, row(page, "acc.target"))).getByRole("button", { name: /Deactivate/ }).click());
    const raw = toggle.body.toString("utf8");
    expect(raw).toContain(ID.target); // the action args are posted as JSON: ["<id>", false]
    for (const id of [ID.csrf, ID.csrf.toUpperCase(), ID.asha, ID.goneadm, "not-a-uuid", `${ID.target}' or '1'='1`]) {
      const r = await replay(page.request, toggle, { origin: BASE }, raw.replace(ID.target, id));
      const text = await r.text();
      expect(text, id).toContain("Not found");
      expect(text, id).not.toContain('"ok":true');
    }
    expect((await fakeSignIn("acc.csrf")).status).toBe(200); // the caller was not banned
    expect((await fakeSignIn("asha.admin")).status).toBe(200);
    await expectOfficerUntouched(ID.target, "acc.target");
  });

  test("deactivate → GoTrue password sign-in refused (user_banned); reactivate → allowed again; badge follows", async ({ page }) => {
    expect((await fakeSignIn("acc.login")).status).toBe(200);
    await openEmployees(page, "acc.adm");
    const r = row(page, "acc.login");
    const md = await manage(page, r);
    await md.getByRole("button", { name: /Deactivate/ }).click();
    await expect(md.getByRole("status")).toHaveText("Officer deactivated.");
    await expect(r.getByText("Inactive", { exact: true })).toBeVisible();
    const refused = await fakeSignIn("acc.login");
    expect(refused.status).toBe(400);
    expect(refused.body.error_code).toBe("user_banned");
    expect((await profileRow(ID.login))?.active).toBe(false);
    await md.getByRole("button", { name: /Reactivate/ }).click();
    await expect(md.getByRole("status")).toHaveText("Officer reactivated.");
    await expect(r.getByText("Active", { exact: true })).toBeVisible();
    expect((await fakeSignIn("acc.login")).status).toBe(200);
    expect((await profileRow(ID.login))?.active).toBe(true);
  });

  test("keyboard: after toggling with Enter, focus stays on the (relabelled) toggle button", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    const r = row(page, "acc.focus");
    const md = await manage(page, r);
    await md.getByRole("button", { name: /Deactivate/ }).focus();
    await page.keyboard.press("Enter");
    await expect(md.getByRole("status")).toHaveText("Officer deactivated.");
    const reactivate = md.getByRole("button", { name: /Reactivate acc\.focus/ });
    await expect(reactivate).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(md.getByRole("status")).toHaveText("Officer reactivated.");
    await expect(md.getByRole("button", { name: /Deactivate acc\.focus/ })).toBeFocused();
  });

  test("a network failure during Deactivate shows an inline error and keeps the page (no error boundary)", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    await page.route("**/employees", (route) => (route.request().method() === "POST" ? route.abort("internetdisconnected") : route.continue()));
    const r = row(page, "acc.xss"); // the click never reaches the server, so the shared row is not changed
    const md = await manage(page, r);
    await md.getByRole("button", { name: /Deactivate/ }).click();
    await expect(md.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0);
    await closeForm(page); // the Sheet is modal: the page behind it is inert until it closes
    await expect(page.getByRole("heading", { level: 1, name: "Employees" })).toBeVisible();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    expect((await profileRow(ID.xss))?.active).toBe(true);
  });

  test("double-click deactivate then reactivate: profile and sign-in agree at the end", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    const r = row(page, "acc.reset");
    const md = await manage(page, r);
    await md.getByRole("button", { name: /Deactivate/ }).dblclick();
    await expect(r.getByText("Inactive", { exact: true })).toBeVisible();
    expect((await profileRow(ID.reset))?.active).toBe(false);
    expect((await fakeSignIn("acc.reset")).status).toBe(400);
    await md.getByRole("button", { name: /Reactivate/ }).click();
    await expect(r.getByText("Active", { exact: true })).toBeVisible();
    expect((await fakeSignIn("acc.reset")).status).toBe(200);
  });

  test("the password never appears in the page, the action request's response, or the reset response", async ({ page }) => {
    await openEmployees(page, "acc.adm");
    const pw = "Unique-Leak-Pw-77";
    const bodies: string[] = [];
    page.on("response", async (res) => {
      if (res.request().method() === "POST" && res.request().headers()["next-action"]) bodies.push(await res.text().catch(() => ""));
    });
    await openForm(page);
    await page.getByLabel("Full name").fill("Leak Check");
    await page.getByLabel("Username").fill("acc.leak.new");
    await page.getByLabel("Temporary password").fill(pw);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Officer acc.leak.new created." })).toBeVisible();
    await expect(page.getByLabel("Temporary password")).toHaveValue("");
    await closeForm(page);
    const r = row(page, "acc.pwleak");
    const md = await manage(page, r);
    await md.getByLabel(/New password for acc.pwleak/).fill(pw);
    await md.getByRole("button", { name: "Reset password" }).click();
    await expect(md.getByRole("status")).toHaveText("Password updated.");
    await page.reload();
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const b of bodies) expect(b).not.toContain(pw);
    expect(await page.content()).not.toContain(pw);
    expect((await fakeSignIn("acc.pwleak", pw)).status).toBe(200);
    expect((await fakeSignIn("acc.leak.new", pw)).status).toBe(200);
  });

  test("rate limit: the 10th create in a minute succeeds, the 11th is refused and not created", async ({ page }) => {
    test.setTimeout(120_000);
    await openEmployees(page, "acc.rl");
    await openForm(page);
    for (let i = 1; i <= 11; i++) {
      const username = `acc.rl.${String(i).padStart(2, "0")}`;
      await expect(page.getByRole("button", { name: "Create" })).toBeEnabled();
      await page.getByLabel("Full name").fill(`Rate ${i}`);
      await page.getByLabel("Username").fill(username);
      await page.getByLabel("Temporary password").fill("Rate-limit-pw-1");
      await page.getByRole("button", { name: "Create" }).click();
      const msg = page.getByRole("dialog").locator("p[role]");
      if (i <= 10) await expect(msg).toHaveText(`Officer ${username} created.`);
      else await expect(msg).toHaveText("Too many new officers. Try again in a minute.");
    }
    expect(await profileByName("acc.rl.10")).toHaveLength(1);
    expect(await profileByName("acc.rl.11")).toEqual([]);
  });
});
