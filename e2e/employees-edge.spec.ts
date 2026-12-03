// T3.1b edge cases in the browser: joint-working and last-seen wording, IST times, zero counts, selfie path
// filtering, route link, escaping, auth refusal, client chunks, CSP (incl. the Sheet's scroll lock), no `style`,
// the Add officer Sheet (focus trap, Escape, focus return, T1.6 create), 200 officers, and layout at 375/1280.
// Rows go into employee_today_v through the fake's REST API (service key) in per-project id blocks, and are deleted
// afterwards so other specs that open /employees do not see them.
import { expect, test, type Page } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const XSS_NAME = `<img src=x onerror="window.__xss=1">Kavya Ramaswamy`;
const XSS_HQ = `<script>window.__xss=2</script>Tirunelveli`;
const XSS_BEAT = `"><svg onload="window.__xss=3">Palayamkottai`;
const XSS_DIST = `<iframe src="javascript:window.__xss=4"></iframe>Nellai Agencies`;
const XSS_JOINT = `<b onmouseover="window.__xss=5">Suresh</b>`;

async function rest(method: string, path: string, body?: unknown) {
  const res = await fetch(`${FAKE}/rest/v1/${path}`, {
    method,
    headers: { ...svc, "content-type": "application/json", prefer: "return=minimal" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
}
async function upload(key: string) {
  const res = await fetch(`${FAKE}/storage/v1/object/${key}`, { method: "POST", headers: { ...svc, "content-type": "image/jpeg", "x-upsert": "true" }, body: new Uint8Array([1, 2, 3]) });
  if (!res.ok) throw new Error(`upload ${key}: ${res.status}`);
}

const mobile = (p: string) => p === "mobile";
// 12-hex tail: 0000000ee + a|b + 2 digits (edge rows); 0000ef + a|b + 5 digits (volume rows).
const idFor = (p: string, n: number) => `00000000-0000-4000-8000-0000000ee${mobile(p) ? "b" : "a"}${String(n).padStart(2, "0")}`;
const bigIdFor = (p: string, n: number) => `00000000-0000-4000-8000-0000ef${mobile(p) ? "b" : "a"}${String(n).padStart(5, "0")}`;
const EDGE_N = 9;
// Both projects seed at once and see each other's rows: usernames and names carry the project letter.
const u = (s: string) => `ee.${test.info().project.name.slice(0, 1)}.${s}`;
const nm = (s: string) => `${s} ${test.info().project.name.slice(0, 1).toUpperCase()}`;
const delIds = (ids: string[]) => rest("DELETE", `employee_today_v?id=in.(${ids.join(",")})`);

const base = {
  attendance_id: null, beat: null, distributor_name: null, joint_working: null, joint_role: null, joint_name: null, checked_in_at: null, work_started_at: null,
  work_ended_at: null, selfie_path: null, visits_today: 0, orders_today: 0, last_lat: null, last_lng: null, last_seen: null, status: "not_checked_in", location_off_since: null,
};

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, info) => {
  const p = info.project.name;
  const day = istToday();
  const at = (hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();
  const ago = (min: number) => new Date(Date.now() - min * 60_000 - 5_000).toISOString();
  // the strict signing rule: checkin-selfies/<uuid>/<YYYY-MM-DD>/<uuid>.jpg
  const selfie = `checkin-selfies/${idFor(p, 1)}/${day}/${idFor(p, 1)}.jpg`;
  const other = `visit-photos/${idFor(p, 2)}/${day}/v.jpg`; // exists, but is not a check-in selfie
  await upload(selfie);
  await upload(other);
  const loose = `checkin-selfies/${idFor(p, 7)}/${day}/s.jpg`; // exists in the bucket, but the file name is not a UUID
  await upload(loose);
  await delIds(Array.from({ length: EDGE_N }, (_, i) => idFor(p, i + 1))); // idempotent on retry
  const working = { status: "working", checked_in_at: at("09:20"), work_started_at: at("09:30") };
  await rest("POST", "employee_today_v", [
    { ...base, ...working, id: idFor(p, 1), username: u("xss"), full_name: XSS_NAME, hq: XSS_HQ, active: true, beat: XSS_BEAT, distributor_name: XSS_DIST,
      joint_working: true, joint_role: "SSO", joint_name: XSS_JOINT, selfie_path: selfie, visits_today: 5, orders_today: 3, last_seen: ago(0) },
    { ...base, ...working, id: idFor(p, 2), username: u("outside"), full_name: nm("Ee Outside Bucket"), hq: "Erode", active: true, selfie_path: other, last_seen: ago(59) },
    { ...base, ...working, id: idFor(p, 3), username: u("trav"), full_name: nm("Ee Traversal Path"), hq: "Erode", active: true,
      selfie_path: `checkin-selfies/../${other}`, last_seen: ago(60) },
    { ...base, ...working, id: idFor(p, 4), username: u("nojname"), full_name: nm("Ee Joint Noname"), hq: "Erode", active: true, joint_working: true, joint_role: "TSM", joint_name: null,
      checked_in_at: at("00:00"), last_seen: ago(1) },
    { ...base, ...working, id: idFor(p, 5), username: u("late"), full_name: nm("Ee Late Checkin"), hq: "Erode", active: true, joint_working: false, checked_in_at: at("23:59"),
      location_off_since: at("09:30") },
    { ...base, ...working, id: idFor(p, 7), username: u("loose"), full_name: nm("Ee Loose Selfie"), hq: "Erode", active: true, selfie_path: loose, last_seen: ago(2) },
    { ...base, id: idFor(p, 6), username: u("zero"), full_name: nm("Ee Zero Counts"), hq: null, active: false },
  ]);
});

test.afterAll(async ({}, info) => {
  await delIds(Array.from({ length: EDGE_N }, (_, i) => idFor(info.project.name, i + 1)));
});

const row = (page: Page, username: string) => page.getByRole("row").filter({ has: page.getByText(username, { exact: true }) });
const cell = (page: Page, username: string, label: string) => row(page, username).locator(`td[data-label="${label}"]`);

async function trackCsp(page: Page) {
  const console: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) console.push(m.text());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  return async () => {
    const dom = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
    expect([...dom, ...console]).toEqual([]);
  };
}
// The Sheet's scroll lock restores <body> through CSSOM and leaves an empty style="" behind; that carries no style.
const noStyle = (page: Page) =>
  page
    .locator("[style]:not(next-route-announcer, #__next-route-announcer__)")
    .evaluateAll((els) => els.filter((e) => !(e.tagName === "BODY" && e.getAttribute("style") === "")).map((e) => e.outerHTML.slice(0, 120)));

test.describe("columns", () => {
  test("joint working, last seen wording, IST times, zero counts, inactive", async ({ page }) => {
    await loginAs(page);
    await page.goto("/employees");
    await expect(cell(page, u("xss"), "Joint working")).toHaveText(`SSO · ${XSS_JOINT}`);
    await expect(cell(page, u("nojname"), "Joint working")).toHaveText("TSM");
    await expect(cell(page, u("late"), "Joint working")).toHaveText("No");
    await expect(cell(page, u("zero"), "Joint working")).toHaveText("No");

    await expect(cell(page, u("xss"), "Last seen")).toHaveText("0 min ago");
    await expect(cell(page, u("outside"), "Last seen")).toHaveText("59 min ago");
    await expect(cell(page, u("trav"), "Last seen")).toHaveText("60 min ago");
    await expect(cell(page, u("zero"), "Last seen")).toHaveText("never today");
    const off = cell(page, u("late"), "Last seen").getByText("Location off since 09:30", { exact: true });
    await expect(off).toBeVisible();
    await expect(off).toHaveClass(/text-destructive/);

    await expect(cell(page, u("nojname"), "Check-in")).toHaveText("00:00");
    await expect(cell(page, u("late"), "Check-in")).toHaveText("23:59");
    await expect(cell(page, u("zero"), "Check-in")).toHaveText("—");
    await expect(cell(page, u("zero"), "Visits today")).toHaveText("0");
    await expect(cell(page, u("zero"), "Orders")).toHaveText("0");
    await expect(cell(page, u("xss"), "Visits today")).toHaveText("5");
    await expect(cell(page, u("xss"), "Orders")).toHaveText("3");
    await expect(cell(page, u("zero"), "HQ")).toHaveText("—");
    await expect(cell(page, u("zero"), "Officer").getByText("Inactive", { exact: true })).toBeVisible();
    await expect(cell(page, u("late"), "Officer").getByText("Active", { exact: true })).toBeVisible();
    // account actions live in the row's Manage sheet, not in the row itself
    await expect(row(page, u("zero")).getByRole("button", { name: /Reactivate/ })).toHaveCount(0);
    const manage = row(page, u("zero")).getByRole("button", { name: `Manage ${u("zero")}` });
    await manage.click();
    const sheet = page.getByRole("dialog", { name: `Manage ${nm("Ee Zero Counts")}` });
    await expect(sheet.getByRole("button", { name: /Reactivate/ })).toBeVisible();
    await expect(sheet.getByRole("button", { name: /Deactivate/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(manage).toBeFocused();
  });

  test("route link: the officer's id and today's IST date; it opens the route page", async ({ page }, info) => {
    await loginAs(page);
    await page.goto("/employees");
    const link = row(page, u("late")).getByRole("link", { name: `Route for ${nm("Ee Late Checkin")}` });
    const href = await link.getAttribute("href");
    const parsed = new URL(href!, "http://x");
    expect(parsed.pathname).toBe("/routes");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({ officer: idFor(info.project.name, 5), date: istToday() });
    await link.click();
    await expect(page).toHaveURL((url) => url.pathname === "/routes" && url.searchParams.get("officer") === idFor(info.project.name, 5));
  });
});

test.describe("selfies", () => {
  test("only strict check-in selfie paths get a signed thumbnail; the rest of the row is intact", async ({ page }) => {
    await loginAs(page);
    await page.goto("/employees");
    const img = cell(page, u("xss"), "Check-in").getByRole("img");
    await expect(img).toHaveCount(1);
    await expect(img).toHaveAttribute("src", /\/storage\/v1\/object\/sign\/checkin-selfies\//);
    for (const who of [u("outside"), u("trav"), u("loose")]) {
      await expect(cell(page, who, "Check-in").getByRole("img")).toHaveCount(0);
      await expect(cell(page, who, "Check-in")).toHaveText("09:20");
      await expect(cell(page, who, "Today")).toHaveText("Working");
    }
    expect(await page.content()).not.toContain("/object/sign/visit-photos");
  });
});

test.describe("escaping", () => {
  test("HTML/script in name, HQ, beat, distributor and joint name stay inert text", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __xss?: number }).__xss = 0;
    });
    await loginAs(page);
    await page.goto("/employees");
    const r = row(page, u("xss"));
    await expect(r.locator('td[data-label="Officer"] b')).toHaveText(XSS_NAME);
    await expect(cell(page, u("xss"), "HQ")).toHaveText(XSS_HQ);
    await expect(cell(page, u("xss"), "Today's beat")).toHaveText(XSS_BEAT);
    await expect(cell(page, u("xss"), "Distributor")).toHaveText(XSS_DIST);
    expect(await r.locator("script, iframe, svg[onload], img[onerror], b[onmouseover]").count()).toBe(0);
    await r.hover();
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBe(0);
  });
});

test.describe("security", () => {
  test("anonymous requests are refused and leak nothing", async ({ page, request }) => {
    await page.goto("/employees");
    await expect(page).toHaveURL(/\/login/);
    expect(await page.content()).not.toContain(nm("Ee Late Checkin"));
    const res = await request.get("/employees", { headers: { RSC: "1" }, maxRedirects: 0 });
    const body = await res.text();
    expect(body).not.toContain(nm("Ee Late Checkin"));
    expect(body).not.toContain("/object/sign/");
  });

  test("an officer's session is refused", async ({ page }) => {
    await loginAs(page, "field.off");
    await page.goto("/employees");
    await expect(page).toHaveURL(/\/login\?e=role/);
    expect(await page.content()).not.toContain(nm("Ee Late Checkin"));
  });

  test("client chunks carry no service key; no CSP violations or style attributes, also with the Sheet open", async ({ page }) => {
    const check = await trackCsp(page);
    await loginAs(page);
    await page.goto("/employees");
    await expect(row(page, u("xss"))).toHaveCount(1);
    await check();
    expect(await noStyle(page)).toEqual([]);
    await page.getByRole("button", { name: "Add officer" }).click();
    await expect(page.getByRole("dialog", { name: "Add officer" })).toBeVisible();
    await check(); // react-remove-scroll injects a <style>; it must carry the nonce
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await check();
    const srcs = await page.locator("script[src]").evaluateAll((els) => els.map((e) => (e as HTMLScriptElement).src));
    expect(srcs.length).toBeGreaterThan(0);
    for (const src of srcs) {
      const js = await (await page.request.get(src)).text();
      expect(js.includes("canary-service-key"), src).toBe(false);
    }
    expect(await page.content()).not.toContain("canary-service-key");
  });
});

test.describe("Add officer Sheet", () => {
  test("focus is trapped, Escape closes, focus returns to the button; axe clean while open", async ({ page }) => {
    await loginAs(page);
    await page.goto("/employees");
    const trigger = page.getByRole("button", { name: "Add officer" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add officer" });
    await expect(dialog).toBeVisible();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press(i % 3 === 2 ? "Shift+Tab" : "Tab");
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    await noHorizontalScroll(page);
    await axeClean(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test("the T1.6 form creates an officer from inside the Sheet; the new officer is listed as not checked in", async ({ page }, info) => {
    await loginAs(page);
    await page.goto("/employees");
    const user = `ee.${mobile(info.project.name) ? "m" : "d"}${Date.now().toString(36)}`;
    await page.getByRole("button", { name: "Add officer" }).click();
    const dialog = page.getByRole("dialog", { name: "Add officer" });
    await dialog.getByLabel("Full name").fill("Ee Sheet Created");
    await dialog.getByLabel("HQ").fill("Vellore");
    await dialog.getByLabel("Username").fill(user);
    await dialog.getByLabel("Temporary password").fill("Correct-horse-9");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog.getByRole("status")).toHaveText(`Officer ${user} created.`);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.reload();
    await expect(cell(page, user, "Today")).toHaveText("Not checked in");
    await expect(cell(page, user, "Last seen")).toHaveText("never today");
  });
});

test.describe("volume and layout", () => {
  test("200 officers render; the page stays usable; layout at 375/1280; axe clean", async ({ page }, info) => {
    test.setTimeout(120_000);
    const p = info.project.name;
    const ids = Array.from({ length: 200 }, (_, i) => bigIdFor(p, i));
    await delIds(ids);
    await rest(
      "POST",
      "employee_today_v",
      ids.map((id, i) => ({ ...base, id, username: `ef.${p.slice(0, 1)}${String(i).padStart(3, "0")}`, full_name: `Bulk Officer ${p.slice(0, 1)}${String(i).padStart(3, "0")}`,
        hq: "Salem", active: true, status: i % 2 ? "working" : "not_checked_in", visits_today: i })),
    );
    try {
      await loginAs(page);
      const t0 = Date.now();
      await page.goto("/employees");
      await expect(page.getByRole("row").filter({ hasText: `Bulk Officer ${p.slice(0, 1)}` })).toHaveCount(200);
      expect(Date.now() - t0).toBeLessThan(30_000);
      // still usable: the last row's controls work and the Sheet opens
      const last = row(page, `ef.${p.slice(0, 1)}199`);
      await last.getByRole("link", { name: /Route for/ }).scrollIntoViewIfNeeded();
      await expect(last.getByRole("link", { name: /Route for/ })).toBeVisible();
      await page.getByRole("button", { name: "Add officer" }).click();
      await expect(page.getByRole("dialog", { name: "Add officer" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await noHorizontalScroll(page);
      const region = page.getByRole("region", { name: "Employees table" });
      if (mobile(p)) {
        // 375: rows stack as blocks (no table header visible), the page does not scroll sideways
        await expect(page.locator("thead")).toHaveClass(/sr-only/);
        expect(await page.locator("tbody tr").first().evaluate((e) => getComputedStyle(e).display)).toBe("block");
        // every stacked card fits the region (the visually hidden <thead> may still widen region.scrollWidth)
        const rr = await region.evaluate((e) => e.getBoundingClientRect().right);
        const over = await page.locator("tbody td").evaluateAll((els, right) => els.filter((e) => e.getBoundingClientRect().right > right + 1).length, rr);
        expect(over).toBe(0);
      } else {
        // 1280: a real table
        await expect(page.getByRole("columnheader", { name: "Joint working" })).toBeVisible();
        expect(await page.locator("tbody tr").first().evaluate((e) => getComputedStyle(e).display)).toBe("table-row");
        // The edge rows seeded above (both projects) hold long unbreakable XSS strings, which may widen the table;
        // that overflow must stay inside the focusable scroll region (the page check above), never the page.
        await expect(region).toHaveAttribute("tabindex", "0");
        expect(await region.evaluate((e) => getComputedStyle(e).overflowX)).toBe("auto");
        // With only the 200 realistic rows laid out, the table fits 1280 without any sideways scroll.
        const { sw, cw } = await region.evaluate((r) => {
          const others = [...r.querySelectorAll("tbody tr")].filter((tr) => !(tr.textContent ?? "").includes("Bulk Officer")) as HTMLElement[];
          for (const tr of others) tr.hidden = true;
          const m = { sw: r.scrollWidth, cw: r.clientWidth };
          for (const tr of others) tr.hidden = false;
          return m;
        });
        expect(sw).toBeLessThanOrEqual(cw);
      }
      expect(await noStyle(page)).toEqual([]);
      await axeClean(page);
      // viewport only: a full-page capture of 200 stacked cards exceeds the browser surface limit
      await page.screenshot({ path: `test-results/screens/${p}/employees-edge-200.png` });
    } finally {
      await delIds(ids);
    }
  });
});

// Last on purpose: the file is serial, so a failure here must not skip the tests above.
test.describe("Manage sheet", () => {
  test("an open Manage sheet stays on its officer when a refresh inserts a row above it", async ({ page }, info) => {
    await loginAs(page);
    await page.goto("/employees");
    // a real (T1.6-created) officer, so the account actions succeed and revalidate /employees
    const user = `ee.${mobile(info.project.name) ? "m" : "d"}g${Date.now().toString(36)}`;
    const name = `Ee Manage Target ${user}`;
    await page.getByRole("button", { name: "Add officer" }).click();
    const add = page.getByRole("dialog", { name: "Add officer" });
    await add.getByLabel("Full name").fill(name);
    await add.getByLabel("HQ").fill("Vellore");
    await add.getByLabel("Username").fill(user);
    await add.getByLabel("Temporary password").fill("Correct-horse-9");
    await add.getByRole("button", { name: "Create" }).click();
    await expect(add.getByRole("status")).toHaveText(`Officer ${user} created.`);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.reload();

    await row(page, user).getByRole("button", { name: `Manage ${user}` }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toHaveAccessibleName(`Manage ${name}`);
    // Meanwhile a row whose name sorts first appears; the action's refresh shifts every row down by one.
    await rest("POST", "employee_today_v", [{ ...base, id: idFor(info.project.name, 8), username: u("first"), full_name: nm("Aaa First Officer"), hq: "Erode", active: true }]);
    try {
      await sheet.getByRole("button", { name: `Deactivate ${user}` }).click();
      await expect(sheet.getByRole("status")).toHaveText("Officer deactivated.");
      // the refresh landed (CSS locators: the modal hides the table from the accessibility tree)
      await expect(page.locator("tbody tr").filter({ hasText: u("first") })).toHaveCount(1);
      // the open sheet must still be about the same officer, or its next click acts on someone else
      await expect(sheet).toHaveAccessibleName(`Manage ${name}`);
      await expect(sheet.getByRole("button", { name: `Reactivate ${user}` })).toBeVisible();
      await expect(page.locator("tbody tr").filter({ hasText: user }).getByText("Inactive", { exact: true })).toHaveCount(1);
    } finally {
      await delIds([idFor(info.project.name, 8)]);
    }
  });
});
