// T3.5b edge cases in the browser: the date param (future, impossible, repeated, arrays), status text and bold
// for unread vs read, openReport (already read, double click, two tabs, Origin missing / foreign, anonymous,
// officer cookie, deactivated admin, non-UUID), the badge (every admin page; nothing on RPC error), print
// (window.print, print media hides nav + sidebar, no Email to me), Open route, CSP / style / service key, and
// layout + axe + focus at 375 and 1280 (projects).
// The reports_for_day / mark_report_read stubs are global per name on the fake; they are registered here with the
// SAME payload and `user` (rep.admin) as e2e/reports.spec.ts, so whichever spec registers last changes nothing.
// Data variety (checked_in, partial / huge / HTML summaries, IST boundaries) lives in tests/reports-edge.test.ts.
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs as login, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const BASE = `http://localhost:${process.env.E2E_APP_PORT ?? "3200"}`;
const istDay = (offsetDays = 0) => new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
const DAY = istDay();
const YESTERDAY = istDay(-1);
const TOMORROW = istDay(1);
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();
const REP = "00000000-0000-4000-8000-0000000e0012"; // rep.admin, seeded by global-setup
const loginAs = (page: Page, user = "rep.admin") => login(page, user);
const R1 = "00000000-0000-4000-8000-0000000c0001";
const R2 = "00000000-0000-4000-8000-0000000c0002";
const R3 = "00000000-0000-4000-8000-0000000c0003";
const O1 = "00000000-0000-4000-8000-000000000002";

// ---- identical to e2e/reports.spec.ts (that file can't be imported without re-registering its tests) ----
const summary = {
  beat: "T. Nagar – Pondy Bazaar", distributor_name: "Sri Balaji Agencies, Chennai", joint_working: true, joint_role: "TSM", joint_name: "Ramesh Iyer",
  visits: 2, orders: 1, order_value: 145000, km: 12.4,
  visit_list: [
    { at: at("10:00"), shop_name: "Sri Murugan Stores, T. Nagar", shopkeeper_name: "Murugan Selvam", outcome: "order", order_value: 145000 },
    { at: at("11:30"), shop_name: "Ananda Bhavan Provisions, Madurai", shopkeeper_name: "<i>Lakshmi</i> Narayanan", outcome: "not_converted", order_value: null },
  ],
};
const base = { username: "x", attendance_id: "a", sent_at: at("17:00"), sent_via: "finish" };
const ROWS = [
  { ...base, officer_id: O1, full_name: "Karthik Subramanian", hq: "Chennai", checked_in_at: at("09:00"), work_started_at: at("09:00"), work_ended_at: at("17:00"), report_id: R1, read_at: null, summary, status: "sent" },
  { ...base, officer_id: "o2", full_name: "Lakshmi Priya", hq: "Madurai", checked_in_at: at("09:10"), work_started_at: at("09:10"), work_ended_at: at("21:00"), report_id: R2, sent_via: "auto", read_at: at("21:30"), summary: { ...summary, beat: "Anna Nagar – Meenakshi Bazaar", distributor_name: "Kalyani Traders, Madurai", joint_working: false, visits: 0, orders: 0, order_value: 0, km: 0, visit_list: [] }, status: "auto_sent" },
  { ...base, officer_id: "o5", full_name: "Gone Report Officer", hq: "Salem", checked_in_at: at("09:30"), work_started_at: at("09:30"), work_ended_at: at("17:30"), report_id: R3, read_at: at("18:00"), summary, status: "sent" },
  { ...base, officer_id: "o3", full_name: "Senthil Kumar", hq: "Coimbatore", checked_in_at: at("09:20"), work_started_at: at("09:20"), work_ended_at: null, report_id: null, read_at: null, summary: null, status: "working" },
  { ...base, officer_id: "o4", full_name: "Divya Bharathi", hq: "Tirunelveli", attendance_id: null, checked_in_at: null, work_started_at: null, work_ended_at: null, report_id: null, read_at: null, summary: null, status: "not_checked_in" },
];
const REPORT_JSON = { id: R1, officer_id: O1, work_date: DAY, summary };

async function stub(name: string, body: unknown) {
  const res = await fetch(`${FAKE}/__fake/rpc-stub/${name}`, { method: "POST", body: JSON.stringify({ ...(body as object), user: REP }) });
  if (!res.ok) throw new Error(`stub ${name}: ${res.status}`);
}
test.beforeAll(async () => {
  await stub("reports_for_day", { result: ROWS });
  await stub("mark_report_read", { result: REPORT_JSON, errorsFor: { arg: "p_id", values: { [R3]: "not_found" } } });
});
// ---- end of shared payload ----

const officerButton = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
const panelOf = (page: Page, name = "Karthik Subramanian") => page.getByRole("region", { name: new RegExp(`${name} · `) });
const isAction = (r: { method(): string; headers(): Record<string, string> }) => r.method() === "POST" && !!r.headers()["next-action"];

async function openKarthik(page: Page) {
  await loginAs(page);
  await page.goto("/reports");
  await officerButton(page, /Karthik Subramanian/).click();
  await expect(panelOf(page)).toBeVisible();
  return panelOf(page);
}

// ------------------------------------------------------------------------------------------------ date param
test.describe("date param", () => {
  const cases: [string, string][] = [
    [`date=${TOMORROW}`, DAY],
    ["date=2999-12-31", DAY],
    ["date=2026-02-30", DAY],
    ["date=2026-13-01", DAY],
    [`date=${YESTERDAY}`, YESTERDAY],
    [`date=${YESTERDAY}&date=junk`, YESTERDAY],
    [`date=junk&date=${YESTERDAY}`, DAY],
    [`date[]=${YESTERDAY}`, DAY],
    [`date=%3Cscript%3E`, DAY],
    ["date=", DAY],
  ];
  for (const [q, want] of cases) {
    test(`?${q} → ${want === DAY ? "today" : "yesterday"}`, async ({ page }) => {
      await loginAs(page);
      const res = await page.goto(`/reports?${q}`);
      expect(res?.status()).toBe(200);
      await expect(page.getByLabel("Date")).toHaveValue(want);
      await expect(page.getByLabel("Date")).toHaveAttribute("max", DAY);
      await expect(page.locator("thead th").first()).toHaveText("Officer");
    });
  }
  test("submitting the form keeps the chosen past date in the URL", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    await page.getByLabel("Date").fill(YESTERDAY);
    await page.getByRole("button", { name: "Show reports" }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]date=${YESTERDAY}`));
    await expect(page.getByLabel("Date")).toHaveValue(YESTERDAY);
  });
});

// ------------------------------------------------------------------------------------------------ list
test.describe("list", () => {
  test("status text per row; unread bold, read and no-report rows normal weight", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    const rowOf = (name: string) => page.locator("tbody tr").filter({ hasText: name });
    const want: [string, string][] = [["Karthik Subramanian", "Sent"], ["Lakshmi Priya", "Auto-sent"], ["Gone Report Officer", "Sent"], ["Senthil Kumar", "Working"], ["Divya Bharathi", "Not checked in"]];
    for (const [name, status] of want) await expect(rowOf(name).locator("td").last(), name).toHaveText(new RegExp(`${status}$`));
    const weight = (name: string) => rowOf(name).locator("td").first().locator("span").first().evaluate((e) => getComputedStyle(e).fontWeight);
    expect(await weight("Karthik Subramanian")).toBe("700");
    for (const n of ["Lakshmi Priya", "Gone Report Officer", "Senthil Kumar", "Divya Bharathi"]) expect(await weight(n), n).not.toBe("700");
    // only rows with a report are buttons
    await expect(officerButton(page, /Senthil Kumar/)).toHaveCount(0);
    await expect(officerButton(page, /Divya Bharathi/)).toHaveCount(0);
    await expect(officerButton(page, /Karthik Subramanian \(unread\)/)).toHaveCount(1);
  });
});

// ------------------------------------------------------------------------------------------------ openReport (UI)
test.describe("openReport in the browser", () => {
  test("an already-read report opens with no error and stays not bold", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    await officerButton(page, /Lakshmi Priya/).click();
    await expect(panelOf(page, "Lakshmi Priya")).toBeVisible();
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
    await expect(page.locator("[data-unread=true]")).toHaveCount(1); // Karthik still unread
  });

  test("a double click sends one mark_report_read action", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    let posts = 0;
    page.on("request", (r) => void (isAction(r) && posts++));
    await officerButton(page, /Karthik Subramanian/).dblclick();
    await expect(panelOf(page)).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(posts).toBe(1);
  });

  test("two tabs open the same report; both show the panel, both rows end up read", async ({ browser }) => {
    const ctx = await browser.newContext();
    const [a, b] = [await ctx.newPage(), await ctx.newPage()];
    await loginAs(a);
    await Promise.all([a.goto("/reports"), b.goto("/reports")]);
    await Promise.all([officerButton(a, /Karthik Subramanian/).click(), officerButton(b, /Karthik Subramanian/).click()]);
    for (const p of [a, b]) {
      await expect(panelOf(p)).toBeVisible();
      await expect(p.locator("[data-unread=true]")).toHaveCount(0);
    }
    await ctx.close();
  });

  test("an error then a success clears the alert", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    await officerButton(page, /Gone Report Officer/).click();
    await expect(page.locator("main").getByRole("alert").filter({ hasText: "no longer exists" })).toBeVisible();
    await officerButton(page, /Karthik Subramanian/).click();
    await expect(panelOf(page)).toBeVisible();
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  });
});

// ------------------------------------------------------------------------------------------------ openReport (replay)
type Captured = { url: string; headers: Record<string, string>; body: string };
async function capture(page: Page): Promise<Captured> {
  await loginAs(page);
  await page.goto("/reports");
  const req = page.waitForRequest(isAction);
  await officerButton(page, /Karthik Subramanian/).click();
  const r = await req;
  await expect(panelOf(page)).toBeVisible();
  return { url: r.url(), headers: r.headers(), body: r.postData() ?? "" };
}
const STRIP = ["origin", "cookie", "content-length", "host", "referer"];
function replay(req: APIRequestContext, c: Captured, extra: Record<string, string> = { origin: BASE }, body = c.body) {
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.headers)) if (!STRIP.includes(k) && !k.startsWith("sec-fetch")) h[k] = v;
  return req.fetch(c.url, { method: "POST", headers: { ...h, ...extra }, data: body, maxRedirects: 0 });
}
async function as(browser: Browser, user: string | null) {
  const ctx = await browser.newContext({ baseURL: BASE });
  if (user) {
    const p = await ctx.newPage();
    await login(p, user);
    await p.close();
  }
  return ctx;
}

test.describe("openReport replayed (desktop only: server behaviour)", () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "viewport-independent"));

  test("same Origin with the admin cookie: ok (control); a non-UUID id is refused", async ({ page }) => {
    const c = await capture(page);
    expect(c.body).toContain(R1);
    expect(await (await replay(page.request, c)).text()).toContain('"ok":true');
    for (const bad of ["not-a-uuid", `${R1}' or '1'='1`, "../../x"]) {
      const t = await (await replay(page.request, c, { origin: BASE }, c.body.replace(R1, bad))).text();
      expect(t, bad).toContain("That report id is not valid.");
      expect(t, bad).not.toContain('"ok":true');
    }
  });

  test("foreign, null or suffix-extended Origin is refused", async ({ page }) => {
    const c = await capture(page);
    for (const origin of ["http://evil.example", "null", `${BASE}.evil.example`]) {
      const t = await (await replay(page.request, c, { origin })).text();
      expect(t, origin).not.toContain('"ok":true');
    }
  });

  test("a missing Origin header is refused", async ({ page }) => {
    const c = await capture(page);
    const t = await (await replay(page.request, c, {})).text();
    expect(t).not.toContain('"ok":true');
  });

  test("anonymous, officer cookie and deactivated admin cannot open a report", async ({ page, browser }) => {
    const c = await capture(page);
    for (const user of [null, "field.off", "gone.adm"]) {
      const ctx = await as(browser, user);
      const res = await replay(ctx.request, c);
      const t = await res.text();
      expect(t, String(user)).not.toContain('"ok":true');
      expect(t, String(user)).not.toContain("Sri Murugan Stores");
      await ctx.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ badge
test.describe("unread badge", () => {
  for (const path of ["/", "/employees", "/routes", "/visits", "/reports", "/analytics"]) {
    test(`shown in the nav on ${path}`, async ({ page }) => {
      await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
      await loginAs(page);
      await page.goto(path);
      await expect(page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: /Daily reports/ })).toContainText("2 unread reports");
    });
  }

  test("an RPC error (account without a stub) renders no badge and an alert on /reports", async ({ page }) => {
    await loginAs(page, "asha.admin");
    await page.goto("/reports");
    const link = page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: /Daily reports/ });
    await expect(link).toBeVisible();
    await expect(link).not.toContainText(/unread|\d/);
    await expect(page.locator("main").getByRole("alert")).toContainText("Reports are unavailable");
    await expect(page.locator("main").getByRole("alert")).not.toContainText(/not_stubbed|bad_response|error/i);
  });
});

// ------------------------------------------------------------------------------------------------ print
test.describe("print", () => {
  test("print media hides nav, sidebar, filter form and table; keeps the panel; no print button or Email to me", async ({ page }) => {
    const panel = await openKarthik(page);
    await page.emulateMedia({ media: "print" });
    await expect(page.locator('aside[aria-label="Sidebar"]')).toBeHidden();
    await expect(page.getByRole("navigation", { name: "Admin" })).toBeHidden();
    await expect(page.locator("main form")).toBeHidden();
    await expect(page.locator("main > div.no-print")).toBeHidden();
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Sri Murugan Stores, T. Nagar")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Print / Save as PDF" })).toBeHidden();
    await expect(panel.getByRole("link", { name: "Open route" })).toBeHidden();
    await expect(page.getByText(/Email to me/i)).toHaveCount(0);
    await shot(page, "reports-print");
    await page.emulateMedia({ media: "screen" });
    await expect(page.getByRole("navigation", { name: "Admin" })).toBeVisible();
  });

  test("Print calls window.print once per click", async ({ page }) => {
    const panel = await openKarthik(page);
    await page.evaluate(() => {
      const w = window as unknown as { __printed: number };
      w.__printed = 0;
      window.print = () => void (w.__printed += 1);
    });
    const btn = panel.getByRole("button", { name: "Print / Save as PDF" });
    await btn.click();
    await btn.click();
    expect(await page.evaluate(() => (window as unknown as { __printed: number }).__printed)).toBe(2);
    await expect(page.getByRole("button", { name: /Email/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Email/i })).toHaveCount(0);
  });
});

// ------------------------------------------------------------------------------------------------ Open route
test("Open route goes to /routes with the officer and the report date", async ({ page }) => {
  await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  const panel = await openKarthik(page);
  const link = panel.getByRole("link", { name: "Open route" });
  const href = (await link.getAttribute("href"))!;
  const u = new URL(href, BASE);
  expect(u.pathname).toBe("/routes");
  expect([...u.searchParams.keys()]).toEqual(["officer", "date"]);
  expect(u.searchParams.get("officer")).toBe(O1);
  expect(u.searchParams.get("date")).toBe(DAY);
  await link.click();
  await expect(page).toHaveURL(`${BASE}/routes?officer=${O1}&date=${DAY}`);
});

// ------------------------------------------------------------------------------------------------ security
test.describe("security", () => {
  test("no CSP violations and no style attributes on the list and with the panel open", async ({ page }) => {
    const msgs: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) msgs.push(m.text());
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __csp: string[] };
      w.__csp = [];
      document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    await loginAs(page);
    await page.goto("/reports");
    await expect(page.locator("main [style], aside [style]")).toHaveCount(0);
    await officerButton(page, /Karthik Subramanian/).click();
    await expect(panelOf(page)).toBeVisible();
    await expect(page.locator("main [style], aside [style]")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(msgs).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __x?: number }).__x)).toBeUndefined();
  });

  test("the service key never reaches the browser on /reports", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "viewport-independent");
    await openKarthik(page);
    const urls = await page.evaluate(() =>
      performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.startsWith(location.origin) && /\.(js|css)(\?|$)/.test(n)),
    );
    expect(urls.length).toBeGreaterThan(2);
    const bodies = [await (await page.request.get("/reports")).text(), await page.content()];
    for (const s of urls) bodies.push(await (await page.request.get(s)).text());
    for (const b of bodies) {
      expect(b.includes(FAKE_SERVICE_KEY)).toBe(false);
      expect(b.includes("SUPABASE_SERVICE_ROLE_KEY")).toBe(false);
    }
  });
});

// ------------------------------------------------------------------------------------------------ layout + focus
test.describe("layout and focus (375 and 1280)", () => {
  test("list and open panel: no sideways scroll, axe clean", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    await noHorizontalScroll(page);
    await axeClean(page);
    await officerButton(page, /Karthik Subramanian/).click();
    await expect(panelOf(page)).toBeVisible();
    await noHorizontalScroll(page);
    await axeClean(page);
    await shot(page, "reports-edge-panel");
  });

  test("touch targets in the panel are at least 44 px tall", async ({ page }) => {
    const panel = await openKarthik(page);
    for (const el of [panel.getByRole("link", { name: "Open route" }), panel.getByRole("button", { name: "Print / Save as PDF" }), officerButton(page, /Lakshmi Priya/)]) {
      expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  });

  test("keyboard: Enter on an officer opens the panel and focus moves into it", async ({ page }) => {
    await loginAs(page);
    await page.goto("/reports");
    await officerButton(page, /Karthik Subramanian/).focus();
    await page.keyboard.press("Enter");
    const panel = panelOf(page);
    await expect(panel).toBeVisible();
    await expect.poll(() => panel.evaluate((p) => p.contains(document.activeElement))).toBe(true);
  });

  test("the panel can be closed and focus returns to the officer button", async ({ page }) => {
    const panel = await openKarthik(page);
    const close = panel.getByRole("button", { name: /close/i });
    await expect(close).toHaveCount(1);
    await close.click();
    await expect(panel).toHaveCount(0);
    await expect(officerButton(page, /Karthik Subramanian/)).toBeFocused();
  });
});
