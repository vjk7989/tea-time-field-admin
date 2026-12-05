// T3.2 edge cases: /api/live refusals and headers, map data edges (bad coordinates, idle boundary, off ring,
// 0 / 200 officers, duplicate names), KPIs after a poll, error banner + recovery, polling stops on navigation,
// inert HTML names in popup / list / initials, popup route links, CSP and origins, layout and axe in edge states.
// Nothing is written to the shared fake: edge data reaches the page through a fulfilled /api/live poll
// (page.clock drives the 20 s timer), so e2e/overview.spec.ts keeps its exact counts.
import { expect, test, type Page, type Route } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll } from "./helpers";

const APP_PORT = process.env.E2E_APP_PORT ?? "3200";
const XSS_IMG = '<img src=x onerror="window.__xss=1">';
const XSS_SCRIPT = "<script>window.__xss=2</script>";
const ALLOWED = ["id", "name", "lat", "lng", "last_seen", "status", "visits", "orders", "location_off_since", "location_mismatch", "order_value"].sort();

type Row = {
  id: string;
  name: string;
  lat: number | null;
  lng: number | null;
  last_seen: string | null;
  status: string;
  visits: number;
  orders: number;
  location_off_since: string | null;
  location_mismatch: boolean;
  order_value: number;
};
const row = (id: string, o: Partial<Row> = {}): Row => ({
  id,
  name: `Officer ${id}`,
  lat: null,
  lng: null,
  last_seen: null,
  status: "working",
  visits: 0,
  orders: 0,
  location_off_since: null,
  location_mismatch: false,
  order_value: 0,
  ...o,
});

const T0 = new Date("2026-12-03T05:00:00.000Z").getTime(); // 10:30 IST
const NOW = T0 + 35_000; // the frozen page clock when the first poll's rows render (see pollOnce)
const iso = (ms: number) => new Date(ms).toISOString();

const kpi = (page: Page, label: string) => page.locator("dl[aria-label=Today] div", { hasText: label }).locator("dd");
const map = (page: Page) => page.getByRole("region", { name: /Live map/ });
const markers = (page: Page) => map(page).locator(".leaflet-marker-icon");

/**
 * Loads the overview with a frozen clock and answers /api/live polls from `queue` (one entry per poll; a number is
 * an error status). Returns a counter of /api/live requests the page made.
 */
async function open(page: Page, queue: (Row[] | number)[]) {
  await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
  const seen = { live: 0 };
  await page.route("**/api/live", async (r: Route) => {
    seen.live += 1;
    const next = queue.shift();
    if (next === undefined) return r.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    if (typeof next === "number") return r.fulfill({ status: next, contentType: "application/json", headers: next === 429 ? { "retry-after": "30" } : {}, body: '{"error":"x"}' });
    return r.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(next) });
  });
  await page.clock.install({ time: T0 });
  await loginAs(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await expect(map(page).locator(".leaflet-tile-pane")).toHaveCount(1); // Leaflet is up
  await page.clock.pauseAt(T0 + 10_000);
  return seen;
}

/** Fires the next poll: the page clock ends frozen at NOW (+ 20 s per extra call). */
async function pollOnce(page: Page, seen: { live: number }, ms = 25_000) {
  const before = seen.live;
  await page.clock.runFor(ms);
  await expect.poll(() => seen.live).toBe(before + 1);
}

// ---- /api/live ----------------------------------------------------------------------------------------------

test.describe("/api/live", () => {
  test("anonymous: 401 JSON, no redirect, no-store", async ({ request }) => {
    const res = await request.get("/api/live", { failOnStatusCode: false, maxRedirects: 0 });
    expect(res.status()).toBe(401);
    expect(res.headers()["content-type"]).toMatch(/application\/json/);
    expect(res.headers()["location"]).toBeUndefined();
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("an officer session is refused with 401 JSON, not redirected", async ({ page }) => {
    await loginAs(page, "field.off");
    const res = await page.request.get("/api/live", { failOnStatusCode: false, maxRedirects: 0 });
    expect(res.status()).toBe(401);
    expect(res.headers()["content-type"]).toMatch(/application\/json/);
  });

  test("a deactivated admin is refused", async ({ page }) => {
    await loginAs(page, "gone.adm");
    const res = await page.request.get("/api/live", { failOnStatusCode: false, maxRedirects: 0 });
    expect([401, 403]).toContain(res.status());
  });

  test("a forged admin JWT in the cookie is refused", async ({ page }) => {
    const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const user = { id: "00000000-0000-4000-8000-000000000001", aud: "authenticated", role: "authenticated", app_metadata: { role: "admin" }, user_metadata: {} };
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub: user.id, role: "authenticated", app_metadata: { role: "admin" }, exp })}.${"A".repeat(43)}`;
    const session = { access_token: token, refresh_token: "forged", token_type: "bearer", expires_in: 3600, expires_at: exp, user };
    await page.context().addCookies([
      { name: "__Host-fa-auth", value: `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" },
    ]);
    const res = await page.request.get("/api/live", { failOnStatusCode: false, maxRedirects: 0 });
    expect(res.status()).toBe(401);
  });

  test("methods other than GET get 405", async ({ page }) => {
    await loginAs(page);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await page.request.fetch("/api/live", { method, failOnStatusCode: false, maxRedirects: 0, headers: { origin: `http://localhost:${APP_PORT}` } });
      expect(res.status(), method).toBe(405);
    }
  });

  test("the admin's rows carry exactly the allowed keys, no-store", async ({ page }) => {
    await loginAs(page);
    const res = await page.request.get("/api/live");
    expect(res.status()).toBe(200);
    expect(res.headers()["cache-control"]).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>[];
    for (const r of body) expect(Object.keys(r).sort()).toEqual(ALLOWED);
  });
});

// ---- Map data -----------------------------------------------------------------------------------------------

test("null island, out-of-range and null coordinates are not plotted; no officer located shows the empty state", async ({ page }) => {
  const seen = await open(page, [
    [
      row("ok", { name: "Plotted One", lat: 13.08, lng: 80.27, last_seen: iso(NOW) }),
      row("zero", { name: "Null Island", lat: 0, lng: 0, last_seen: iso(NOW) }),
      row("lat95", { name: "Lat NinetyFive", lat: 95, lng: 78, last_seen: iso(NOW) }),
      row("lng200", { name: "Lng TwoHundred", lat: 13, lng: 200, last_seen: iso(NOW) }),
      row("none", { name: "No Fix", lat: null, lng: 78 }),
    ],
  ]);
  await pollOnce(page, seen);
  await expect(page.getByRole("button", { name: /Plotted One/ })).toBeVisible();
  await expect(markers(page)).toHaveCount(1);
});

test("no officer has a location: empty state, no markers, every officer listed", async ({ page }) => {
  const seen = await open(page, [[row("a", { name: "Asha Devi" }), row("b", { name: "Bala Murugan", status: "not_checked_in" })]]);
  await pollOnce(page, seen);
  await expect(page.getByText("No employee has shared a location today.")).toBeVisible();
  await expect(markers(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Asha Devi|Bala Murugan/ })).toHaveCount(2);
});

test("0 officers: empty state and zero KPIs", async ({ page }) => {
  const seen = await open(page, [[]]);
  await pollOnce(page, seen);
  await expect(page.getByText("No employee has shared a location today.")).toBeVisible();
  await expect(markers(page)).toHaveCount(0);
  for (const l of ["Checked in", "Working", "Visits today", "Orders today", "Location off"]) await expect(kpi(page, l)).toHaveText("0");
  await expect(kpi(page, "Value today")).toHaveText("₹0");
  await page.clock.resume(); // axe needs running timers
  await axeClean(page);
});

test("idle boundary, future last_seen and location_off_since rings", async ({ page }) => {
  const seen = await open(page, [
    [
      row("edge", { name: "Exactly Ten", lat: 13.0, lng: 80.0, last_seen: iso(NOW - 600_000) }),
      row("over", { name: "Ten Plus", lat: 13.1, lng: 80.1, last_seen: iso(NOW - 600_001) }),
      row("future", { name: "From Future", lat: 13.2, lng: 80.2, last_seen: iso(NOW + 3_600_000) }),
      row("never", { name: "Never Seen", lat: 13.3, lng: 80.3, last_seen: null }),
      row("off", { name: "Off Ring", lat: 13.4, lng: 80.4, last_seen: iso(NOW - 900_000), location_off_since: iso(NOW - 900_000) }),
    ],
  ]);
  await pollOnce(page, seen);
  const pin = (name: string) => map(page).locator(`.leaflet-marker-icon[title="${name}"] > div`);
  await expect(markers(page)).toHaveCount(5);
  await expect(pin("Exactly Ten")).not.toHaveClass(/\bidle\b/);
  await expect(pin("Ten Plus")).toHaveClass(/\bidle\b/);
  await expect(pin("From Future")).not.toHaveClass(/\bidle\b/);
  await expect(pin("Never Seen")).toHaveClass(/\bidle\b/);
  await expect(pin("Off Ring")).toHaveClass(/\boff\b/);
  await expect(pin("Off Ring")).not.toHaveClass(/\bidle\b/); // off wins over idle
  // The red ring is real CSS, not just a class name.
  const ring = await pin("Off Ring").evaluate((el) => getComputedStyle(el).boxShadow);
  expect(ring).toMatch(/rgb\(198, 40, 40\)/);
  await expect(kpi(page, "Location off")).toHaveText("1");
  await expect(page.getByRole("button", { name: /Off Ring/ }).getByText("Location off")).toBeVisible();
  await page.clock.resume(); // Leaflet pans with animation frames
  await page.getByRole("button", { name: /Off Ring/ }).click(); // markers overlap at this zoom; the list row opens the popup
  await expect(map(page).locator(".leaflet-popup-content")).toContainText("Location off since 10:15 IST");
});

test("200 officers render as 200 markers and 200 list rows", async ({ page }) => {
  const rows = Array.from({ length: 200 }, (_, i) => row(`m${i}`, { name: `Bulk ${i}`, lat: 8 + (i % 20) * 0.4, lng: 76 + Math.floor(i / 20) * 0.4, last_seen: iso(NOW) }));
  const seen = await open(page, [rows]);
  await pollOnce(page, seen);
  await expect(markers(page)).toHaveCount(200);
  await expect(page.getByRole("button", { name: /Bulk \d+/ })).toHaveCount(200);
});

test("duplicate names: separate markers, each list row opens its own popup", async ({ page }) => {
  const seen = await open(page, [
    [row("dup-1", { name: "Same Name", lat: 11.0, lng: 77.0, last_seen: iso(NOW), visits: 1 }), row("dup-2", { name: "Same Name", lat: 12.0, lng: 78.0, last_seen: iso(NOW), visits: 7 })],
  ]);
  await pollOnce(page, seen);
  await expect(markers(page)).toHaveCount(2);
  const rows = page.getByRole("button", { name: /Same Name/ });
  await expect(rows).toHaveCount(2);
  await rows.nth(1).click();
  const pop = map(page).locator(".leaflet-popup-content");
  await expect(pop).toContainText("Visits 7");
  await expect(pop.getByRole("link", { name: "View route" })).toHaveAttribute("href", /officer=dup-2(&|$)/);
});

// ---- KPIs, errors, polling lifecycle ------------------------------------------------------------------------

test("KPIs equal the sums and follow a poll that changes the data", async ({ page }) => {
  const seen = await open(page, [
    [
      row("k1", { status: "working", visits: 4, orders: 2, order_value: 100000.5, lat: 13, lng: 80, last_seen: iso(NOW) }),
      row("k2", { status: "checked_in", visits: 1 }),
      row("k3", { status: "finished", visits: 6, orders: 3, order_value: 1134567.25, location_off_since: iso(NOW - 60_000) }),
      row("k4", { status: "not_checked_in" }),
    ],
    [row("k1", { status: "working", visits: 9, orders: 4, order_value: 1500, lat: 13, lng: 80, last_seen: iso(NOW) }), row("k5", { status: "working", visits: 1, orders: 1, order_value: 0.5 })],
  ]);
  await pollOnce(page, seen);
  await expect(kpi(page, "Checked in")).toHaveText("3");
  await expect(kpi(page, "Working")).toHaveText("1");
  await expect(kpi(page, "Visits today")).toHaveText("11");
  await expect(kpi(page, "Orders today")).toHaveText("5");
  await expect(kpi(page, "Value today")).toHaveText("₹12,34,567.75");
  await expect(kpi(page, "Location off")).toHaveText("1");
  await pollOnce(page, seen, 20_000);
  await expect(kpi(page, "Checked in")).toHaveText("2");
  await expect(kpi(page, "Working")).toHaveText("2");
  await expect(kpi(page, "Visits today")).toHaveText("10");
  await expect(kpi(page, "Orders today")).toHaveText("5");
  await expect(kpi(page, "Value today")).toHaveText("₹1,500.50");
  await expect(kpi(page, "Location off")).toHaveText("0");
  await expect(page.getByRole("list").getByRole("button")).toHaveCount(2);
});

test("429 and 503 show the retry notice, keep the last data, and recover", async ({ page }) => {
  const seen = await open(page, [[row("e1", { name: "Kept Row", visits: 3 })], 429, 503, [row("e2", { name: "Fresh Row", visits: 5 })]]);
  const notice = page.getByText("Live data is unavailable. Retrying.");
  await pollOnce(page, seen);
  await expect(kpi(page, "Visits today")).toHaveText("3");
  await expect(notice).toHaveCount(0);
  await pollOnce(page, seen, 20_000);
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: /Kept Row/ })).toBeVisible();
  await pollOnce(page, seen, 20_000);
  await expect(notice).toBeVisible();
  await pollOnce(page, seen, 20_000);
  await expect(notice).toHaveCount(0);
  await expect(kpi(page, "Visits today")).toHaveText("5");
  await expect(page.getByRole("button", { name: /Fresh Row/ })).toBeVisible();
});

test("navigating away stops polling", async ({ page }) => {
  const seen = await open(page, []);
  await pollOnce(page, seen);
  await page.locator('a[href="/visits"]').first().evaluate((a) => (a as HTMLAnchorElement).click()); // client-side navigation
  await page.waitForURL(/\/visits/);
  const before = seen.live;
  await page.clock.runFor(180_000);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.clock.runFor(60_000);
  expect(seen.live).toBe(before);
});

// ---- XSS ------------------------------------------------------------------------------------------------------

test("HTML and script in names stay inert in the popup, list, marker initials and titles", async ({ page }) => {
  const odd = "a&b=c/ü #1";
  const seen = await open(page, [
    [
      row(odd, { name: XSS_IMG, lat: 13.08, lng: 80.27, last_seen: iso(NOW) }),
      row("s2", { name: XSS_SCRIPT, lat: 12.97, lng: 77.59, last_seen: iso(NOW), status: "<b>odd</b>" }),
    ],
  ]);
  await pollOnce(page, seen);
  await expect(markers(page)).toHaveCount(2);
  const img = map(page).locator(`.leaflet-marker-icon[title='${XSS_IMG}']`);
  await expect(img).toHaveText("<S"); // initials as text
  await img.click();
  const pop = map(page).locator(".leaflet-popup-content");
  await expect(pop.locator("strong")).toHaveText(XSS_IMG);
  const link = pop.getByRole("link", { name: "View route" });
  const href = (await link.getAttribute("href"))!;
  const u = new URL(href, "http://x");
  expect(u.pathname).toBe("/routes");
  expect(href).toContain(`officer=${encodeURIComponent(odd)}`);
  expect(u.searchParams.get("officer")).toBe(odd);
  expect.soft(u.searchParams.get("date")).toBe("2026-12-03"); // the IST day of the data (soft: the XSS checks below still run)
  await expect(page.getByRole("button", { name: XSS_SCRIPT })).toBeVisible();
  await expect(page.getByText("<b>odd</b>", { exact: true })).toBeVisible();
  expect(await page.locator("main img:not(.leaflet-tile), main script:not([src]):not([nonce]), main b").count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});

// ---- CSP, origins, server HTML ------------------------------------------------------------------------------

test("no CSP violations, only same-origin and OSM tile requests, no style attribute in server HTML", async ({ page }) => {
  const violations: string[] = [];
  const foreign: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply|connect)/i.test(m.text())) violations.push(m.text());
  });
  await page.addInitScript(() => {
    // eslint-disable-next-line no-console -- runs in the page; Playwright reads it as a console message
    document.addEventListener("securitypolicyviolation", (e) => console.error(`Refused to apply (CSP) ${e.violatedDirective} ${e.blockedURI}`));
  });
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol === "data:" || u.protocol === "blob:") return;
    if (u.origin === `http://localhost:${APP_PORT}` || u.origin === "https://tile.openstreetmap.org") return;
    foreign.push(r.url());
  });
  const seen = await open(page, [[row("c1", { name: XSS_IMG, lat: 13.08, lng: 80.27, last_seen: iso(NOW), location_off_since: iso(NOW - 60_000) })]]);
  await pollOnce(page, seen);
  await markers(page).first().click();
  await expect(map(page).locator(".leaflet-popup-content")).toBeVisible();
  const attribution = map(page).locator(".leaflet-control-attribution");
  await expect(attribution).toContainText("OpenStreetMap");
  await expect(attribution).not.toContainText("Leaflet");
  expect(violations).toEqual([]);
  expect(foreign).toEqual([]);
  expect(await page.locator('link[href*="unpkg"], link[href*="cdn"], script[src*="unpkg"], script[src*="cdn"]').count()).toBe(0);

  const res = await page.request.get("/");
  expect(res.status()).toBe(200);
  const csp = res.headers()["content-security-policy"] ?? "";
  expect(csp).toMatch(/img-src[^;]*https:\/\/tile\.openstreetmap\.org/);
  const text = await res.text();
  expect(text).not.toMatch(/<[a-z][^>]*\sstyle=/i);
  expect(text).not.toMatch(/unpkg\.com|cdnjs|jsdelivr/);
});

// ---- Layout -------------------------------------------------------------------------------------------------

test("layout and axe with edge states (inert names, off ring, notice, open popup)", async ({ page }, info) => {
  const seen = await open(page, [
    [
      row("l1", { name: XSS_IMG, lat: 13.08, lng: 80.27, last_seen: iso(NOW), location_off_since: iso(NOW - 60_000) }),
      row("l2", { name: "A Very Long Officer Name That Keeps Going Past The Card Edge Surely", lat: 12.97, lng: 77.59, last_seen: iso(NOW - 3_600_000) }),
      row("l3", { name: "No Fix", status: "not_checked_in" }),
    ],
    503,
  ]);
  await pollOnce(page, seen);
  await pollOnce(page, seen, 20_000);
  await expect(page.getByText("Live data is unavailable. Retrying.")).toBeVisible();
  await markers(page).first().click();
  const m = (await map(page).boundingBox())!;
  const list = (await page.getByRole("heading", { name: "Field team now" }).boundingBox())!;
  const vp = page.viewportSize()!;
  if (info.project.name === "desktop") {
    expect(list.x).toBeGreaterThan(m.x + m.width - 1);
    expect(Math.abs(list.y - (await page.getByRole("heading", { name: "Live locations" }).boundingBox())!.y)).toBeLessThan(2);
  } else {
    expect(list.y).toBeGreaterThan(m.y + m.height - 1);
    expect(m.width).toBeGreaterThan(vp.width - 40);
    expect(Math.abs(m.height - vp.height * 0.6)).toBeLessThan(2);
  }
  await noHorizontalScroll(page);
  await page.clock.resume(); // axe needs running timers
  await expect(map(page).locator(".leaflet-popup")).toHaveCSS("opacity", "1"); // axe mid-fade measures blended colours
  await axeClean(page);

  // The assistant launcher, when the deployment enables one, must sit above Leaflet's panes and controls.
  const launcher = page.getByRole("button", { name: /assistant/i });
  if ((await launcher.count()) > 0 && (await launcher.first().isVisible())) {
    const b = (await launcher.first().boundingBox())!;
    const top = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("button")?.textContent ?? null, [b.x + b.width / 2, b.y + b.height / 2]);
    expect(top).toMatch(/assistant/i);
  } else {
    test.info().annotations.push({ type: "note", description: "no assistant launcher on the overview" });
  }
});
