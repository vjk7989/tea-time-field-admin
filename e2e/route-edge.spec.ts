// T3.3b edge cases in the browser and over HTTP: param edges (array, traversal, impossible date, uppercase UUID,
// admin and inactive ids), a day with a 300 s and a 301 s hole, out-of-window pings and a later-visit trailing gap,
// a 3k-ping day, escaping of HTML in shop/officer names (textContent), CSP, the service key, anonymous and officer
// access, 375/1280 layout, axe and keyboard reach. Rows are appended through the fake's REST API (no reseed); each
// project gets its own officer ids so the two projects never share rows.
import { expect, test, type Page } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { pathKm, type Pt } from "../lib/geo";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;
const BASE = `http://localhost:${process.env.E2E_APP_PORT || 3200}`;
const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const DAY_MS = 86_400_000;
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}`, "content-type": "application/json" };
const istDay = (offset: number) => new Date(Date.now() + 330 * 60_000 - offset * DAY_MS).toISOString().slice(0, 10);
const DAY = istDay(4);
const LONG_DAY = istDay(5);
const SHOP_NAME = `Chai <img src=x onerror="window.__xss=1"> & <script>window.__xss=2</script>`;
const OFFICER_NAME = "Edge <i>Route</i> Officer";

const ids = (project: string) => {
  const p = project === "mobile" ? "2" : "1";
  return {
    officer: `00000000-0000-4000-8000-0000000ed${p}01`,
    inactive: `00000000-0000-4000-8000-0000000ed${p}02`,
    att: `00000000-0000-4000-8000-0000000ed${p}03`,
    attLong: `00000000-0000-4000-8000-0000000ed${p}04`,
    attInactive: `00000000-0000-4000-8000-0000000ed${p}05`,
    shop: `00000000-0000-4000-8000-0000000ed${p}06`,
    shopNoGeo: `00000000-0000-4000-8000-0000000ed${p}07`,
  };
};

async function insert(table: string, rows: unknown[]) {
  const res = await fetch(`${FAKE}/rest/v1/${table}`, { method: "POST", headers: { ...svc, prefer: "return=minimal" }, body: JSON.stringify(rows) });
  if (!res.ok) throw new Error(`insert ${table}: ${res.status} ${await res.text()}`);
}

const at = (day: string, hhmmss: string) => new Date(`${day}T${hhmmss.length === 5 ? `${hhmmss}:00` : hhmmss}+05:30`).toISOString();
type Ping = { officer_id: string; lat: number; lng: number; accuracy_m: number; recorded_at: string };
let mainPings: Ping[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, info) => {
  const id = ids(info.project.name);
  await insert("profiles", [
    { id: id.officer, username: `edge.route${info.project.name[0]}`, full_name: OFFICER_NAME, role: "officer", hq: null, active: true },
    { id: id.inactive, username: `edge.gone${info.project.name[0]}`, full_name: "Gone Officer", role: "officer", hq: null, active: false },
  ]);
  await insert("attendance", [
    { id: id.att, officer_id: id.officer, work_date: DAY, checked_in_at: at(DAY, "09:00"), checkin_lat: 12.9, checkin_lng: 77.6, work_started_at: at(DAY, "09:00"), work_ended_at: at(DAY, "15:00") },
    { id: id.attLong, officer_id: id.officer, work_date: LONG_DAY, checked_in_at: at(LONG_DAY, "06:00"), checkin_lat: 12.9, checkin_lng: 77.6, work_started_at: at(LONG_DAY, "06:00"), work_ended_at: at(LONG_DAY, "15:00") },
    { id: id.attInactive, officer_id: id.inactive, work_date: DAY, checked_in_at: at(DAY, "09:00"), checkin_lat: 12.9, checkin_lng: 77.6, work_started_at: at(DAY, "09:00"), work_ended_at: at(DAY, "10:00") },
  ]);
  await insert("shops", [
    { id: id.shop, name: SHOP_NAME, lat: 12.95, lng: 77.65 },
    { id: id.shopNoGeo, name: "No GPS Shop", lat: null, lng: null },
  ]);
  await insert("visits", [
    { attendance_id: id.att, shop_id: id.shop, outcome: "order", order_value: 750, lat: 12.903, lng: 77.603, created_at: at(DAY, "09:10") },
    { attendance_id: id.att, shop_id: id.shop, outcome: "not_converted", order_value: null, lat: 12.95, lng: 77.65, created_at: at(DAY, "11:00") },
    { attendance_id: id.att, shop_id: id.shopNoGeo, outcome: "not_converted", order_value: null, lat: null, lng: null, created_at: at(DAY, "12:00") },
  ]);
  // 09:00-09:20 every 2 min; 09:25:00 (exactly 300 s: no gap); 09:30:01 (301 s: gap); to 09:40; off to 10:00; to 10:10;
  // off to 15:00 (trailing, anchored by the 11:00 visit). Plus pings outside the window (08:00, 08:30, 15:30).
  const times = ["09:00", "09:02", "09:04", "09:06", "09:08", "09:10", "09:12", "09:14", "09:16", "09:18", "09:20", "09:25:00", "09:30:01", "09:32", "09:34", "09:36", "09:38", "09:40", "10:00", "10:02", "10:04", "10:06", "10:08", "10:10"];
  mainPings = times.map((t, i) => ({ officer_id: id.officer, lat: 12.9 + i * 0.0004, lng: 77.6 + i * 0.0004, accuracy_m: 10, recorded_at: at(DAY, t) }));
  const outside = ["08:00", "08:30", "15:30"].map((t, i) => ({ officer_id: id.officer, lat: 13 + i, lng: 78, accuracy_m: 10, recorded_at: at(DAY, t) }));
  await insert("location_pings", [...outside, ...mainPings]);

  // 3000 pings at 10 s from 06:00 with five 6-minute holes (every 500 pings); work ends 15:00 (trailing gap, no later visit).
  const long: Ping[] = [];
  let s = 0;
  const t0 = Date.parse(at(LONG_DAY, "06:00"));
  for (let i = 0; i < 3000; i++) {
    if (i > 0 && i % 500 === 0) s += 360;
    long.push({ officer_id: id.officer, lat: 12.9 + Math.sin(i / 40) * 0.01, lng: 77.6 + i * 0.00002, accuracy_m: 10, recorded_at: new Date(t0 + s * 1000).toISOString() });
    s += 10;
  }
  for (let i = 0; i < long.length; i += 1000) await insert("location_pings", long.slice(i, i + 1000));
  await insert("location_pings", [{ officer_id: id.inactive, lat: 12.9, lng: 77.6, accuracy_m: 10, recorded_at: at(DAY, "09:05") }]);
});

const emptyState = (page: Page, name: string | RegExp) => page.getByRole("heading", { level: 2, name });

test.describe("access", () => {
  test("anonymous: /routes with params redirects to /login", async ({ page, request }) => {
    const res = await request.get(`/routes?officer=${ids("desktop").officer}&date=${DAY}`, { maxRedirects: 0 });
    expect([302, 303, 307, 308]).toContain(res.status());
    expect(res.headers()["location"] ?? "").toMatch(/\/login(\?|$)/);
    await page.goto(`/routes?officer=${ids("desktop").officer}&date=${DAY}`);
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText(OFFICER_NAME)).toHaveCount(0);
  });

  test("an officer session cookie is refused (/login?e=role), no route rendered", async ({ page }) => {
    const r = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: "canary-anon-key", "content-type": "application/json" },
      body: JSON.stringify({ email: "field.off@users.field-assist.internal", password: "password" }),
    });
    expect(r.status).toBe(200);
    const s = await r.json();
    await page.context().addCookies([
      { name: "__Host-fa-auth", value: `base64-${Buffer.from(JSON.stringify(s)).toString("base64url")}`, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" },
    ]);
    await page.goto(`/routes?officer=${ids(test.info().project.name).officer}&date=${DAY}`);
    await expect(page).toHaveURL(`${BASE}/login?e=role`);
    await expect(page.getByText(OFFICER_NAME)).toHaveCount(0);
  });
});

test.describe("params", () => {
  test("officer edge values: non-UUID, traversal, admin id, array (first wins) never error", async ({ page }, info) => {
    const id = ids(info.project.name);
    await loginAs(page);
    for (const q of [`officer=not-a-uuid&date=${DAY}`, `officer=..%2F..%2Fetc%2Fpasswd&date=${DAY}`, `officer=${ADMIN_ID}&date=${DAY}`, `officer=x&officer=${id.officer}&date=${DAY}`, `officer=%00&date=${DAY}`]) {
      const res = await page.goto(`/routes?${q}`);
      expect(res!.status(), q).toBe(200);
      await expect(emptyState(page, "Choose an employee"), q).toBeVisible();
    }
    await page.goto(`/routes?officer=${id.officer}&officer=x&date=${DAY}`);
    await expect(page.getByText("Location off 09:40–10:00 (20 min)")).toBeVisible();
  });

  test("uppercase UUID: no error; either the route or choose an employee", async ({ page }, info) => {
    await loginAs(page);
    const res = await page.goto(`/routes?officer=${ids(info.project.name).officer.toUpperCase()}&date=${DAY}`);
    expect(res!.status()).toBe(200);
    await expect(emptyState(page, "Choose an employee").or(page.getByRole("heading", { level: 2, name: /on \d{4}-/ }))).toBeVisible();
  });

  test("date edge values: impossible, traversal, junk-first array show the 30-day window; good-first array is used", async ({ page }, info) => {
    const id = ids(info.project.name);
    await loginAs(page);
    for (const d of ["2026-02-30", "..%2F..%2Fetc%2Fpasswd", `junk&date=${DAY}`, `${istDay(-1)}`, `${istDay(30)}`, "%3Cscript%3E"]) {
      const res = await page.goto(`/routes?officer=${id.officer}&date=${d}`);
      expect(res!.status(), d).toBe(200);
      await expect(emptyState(page, "Date out of range"), d).toBeVisible();
    }
    await page.goto(`/routes?officer=${id.officer}&date=${DAY}&date=junk`);
    await expect(page.getByText("Location off 09:40–10:00 (20 min)")).toBeVisible();
    await page.goto(`/routes?officer=${id.officer}&date=${istDay(29)}`);
    await expect(emptyState(page, `Not checked in on ${istDay(29)}`)).toBeVisible();
  });

});

test.describe("day with edges", () => {
  test("300 s is no gap, 301 s is; out-of-window pings ignored; 3 gaps, all dashed; km = per-segment sum", async ({ page }, info) => {
    await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
    await loginAs(page);
    await page.goto(`/routes?officer=${ids(info.project.name).officer}&date=${DAY}`);
    const labels = page.locator("li", { hasText: /^Location off / });
    await expect(labels).toHaveText(["Location off 09:25–09:30 (5 min)", "Location off 09:40–10:00 (20 min)", "Location off 10:10–15:00 (290 min)"]);
    await expect(page.getByText(/Location off 09:20/)).toHaveCount(0);
    await expect(page.getByText(/Location off 08:/)).toHaveCount(0);
    await expect(page.getByText("Location off since")).toHaveCount(0);

    const map = page.getByRole("region", { name: /Route map/ });
    await expect(map.locator(".leaflet-marker-icon")).toHaveCount(3); // check-in + 2 visits with coordinates
    await expect(map.locator(".leaflet-overlay-pane path[stroke-dasharray]")).toHaveCount(3);
    await expect(map.locator(".leaflet-overlay-pane path[stroke='#14813a']")).toHaveCount(3); // one polyline per segment

    const pts: Pt[] = mainPings.map((p) => ({ lat: p.lat, lng: p.lng, acc: p.accuracy_m, ts: new Date(p.recorded_at) }));
    const km = Math.round(pathKm(pts) * 10) / 10;
    const totals = page.locator("dl");
    await expect(totals.locator("div", { hasText: "Distance" }).locator("dd")).toHaveText(`${km} km`);
    await expect(totals.locator("div", { hasText: "Visits" }).locator("dd")).toHaveText("3");
    await expect(totals.locator("div", { hasText: "Orders" }).locator("dd")).toHaveText("1");
    await expect(totals.locator("div", { hasText: "Time in field" }).locator("dd")).toHaveText("6 h 0 min");
    await expect(page.getByText("3. No GPS Shop")).toBeVisible(); // a visit with no position is listed, not drawn
  });

  test("HTML in shop and officer names renders as text in timeline, header, markers and popups; no script runs; no CSP violation", async ({ page }, info) => {
    const problems: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) problems.push(m.text());
    });
    page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    await page.addInitScript(() => {
      (window as unknown as { __csp: string[] }).__csp = [];
      document.addEventListener("securitypolicyviolation", (e) => (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
    await loginAs(page);
    await page.goto(`/routes?officer=${ids(info.project.name).officer}&date=${DAY}`);

    await expect(page.getByRole("heading", { level: 2 })).toContainText(OFFICER_NAME);
    await expect(page.locator("main i")).toHaveCount(0);
    const map = page.getByRole("region", { name: `Route map for ${OFFICER_NAME}` });
    await expect(map).toBeVisible();
    await expect(page.getByText(`1. ${SHOP_NAME}`)).toBeVisible();
    await expect(map.locator(".leaflet-marker-icon").filter({ hasText: /^1$/ })).toHaveAttribute("title", `1. ${SHOP_NAME}`);
    await map.locator(".leaflet-marker-icon").filter({ hasText: /^2$/ }).click();
    const pop = map.locator(".leaflet-popup-content");
    await expect(pop).toContainText(`2. ${SHOP_NAME}`);
    await expect(pop).toContainText("Not converted");
    expect(await page.locator("main img[src='x'], main script:not([src]):not([nonce])").count()).toBe(0);
    expect(await pop.locator("img, script").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(problems).toEqual([]);
  });

  test("the service key never reaches the browser on the route page", async ({ page }, info) => {
    await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
    await loginAs(page);
    const url = `/routes?officer=${ids(info.project.name).officer}&date=${DAY}`;
    await page.goto(url);
    await expect(page.locator(".leaflet-marker-icon").first()).toBeVisible(); // client chunks (leaflet) loaded
    const scripts = await page.evaluate(() =>
      performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.startsWith(location.origin) && /\.(js|css)(\?|$)/.test(n)),
    );
    expect(scripts.length).toBeGreaterThan(2);
    const bodies = [await (await page.request.get(url)).text(), await page.content()];
    for (const s of scripts) bodies.push(await (await page.request.get(s)).text());
    for (const b of bodies) {
      expect(b.includes(FAKE_SERVICE_KEY)).toBe(false);
      expect(b.includes("SUPABASE_SERVICE_ROLE_KEY")).toBe(false);
    }
  });
});

test.describe("layout and keyboard", () => {
  test("375 stacks with a usable map and no horizontal scroll; 1280 splits; axe clean", async ({ page }, info) => {
    await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
    await loginAs(page);
    await page.goto(`/routes?officer=${ids(info.project.name).officer}&date=${DAY}`);
    const map = page.getByRole("region", { name: /Route map/ });
    await expect(map.locator(".leaflet-marker-icon").first()).toBeVisible();
    const m = (await map.boundingBox())!;
    const vw = page.viewportSize()!.width;
    expect(m.height).toBeGreaterThanOrEqual(300);
    expect(m.x).toBeGreaterThanOrEqual(0);
    expect(m.x + m.width).toBeLessThanOrEqual(vw);
    const t = (await page.getByRole("heading", { name: "Timeline" }).boundingBox())!;
    if (info.project.name === "desktop") {
      expect(vw).toBe(1280);
      expect(t.x).toBeGreaterThan(m.x + m.width - 1);
    } else {
      expect(vw).toBe(375);
      expect(t.y).toBeGreaterThan(m.y + m.height - 1);
      for (const el of await page.locator("main li, main dl > div, main select, main input, main button").all()) {
        const b = await el.boundingBox();
        if (b) expect(b.x + b.width, await el.innerText().catch(() => "")).toBeLessThanOrEqual(vw + 0.5);
      }
    }
    await noHorizontalScroll(page);
    await axeClean(page);
    await shot(page, "route-edge-day");
  });

  test("keyboard: Tab reaches the form, the map, a visit marker (Enter opens its popup) and the scrubber (arrows move it)", async ({ page }, info) => {
    test.skip(info.project.name === "mobile", "keyboard path is viewport-independent");
    await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
    await loginAs(page);
    await page.goto(`/routes?officer=${ids(info.project.name).officer}&date=${DAY}`);
    await expect(page.locator(".leaflet-marker-icon").first()).toBeVisible();
    await page.getByRole("button", { name: "Show route" }).focus();
    const seen: string[] = [];
    let markerHit = false;
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const what = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        if (!a) return "none";
        if (a.classList.contains("leaflet-marker-icon")) return `marker:${a.textContent}`;
        if (a.getAttribute("role") === "region") return "map";
        if (a instanceof HTMLInputElement && a.type === "range") return "slider";
        return a.tagName.toLowerCase();
      });
      seen.push(what);
      if (what === "marker:1" && !markerHit) {
        markerHit = true;
        await page.keyboard.press("Enter");
        await expect(page.locator(".leaflet-popup-content")).toContainText(`1. ${SHOP_NAME}`);
      }
      if (what === "slider") break;
    }
    expect(seen).toContain("map");
    expect(markerHit).toBe(true);
    expect(seen.at(-1)).toBe("slider");
    const slider = page.getByRole("slider");
    const before = await slider.getAttribute("aria-valuetext");
    expect(before).toBe("15:00 IST");
    await page.keyboard.press("ArrowLeft");
    await expect(slider).toHaveAttribute("aria-valuetext", "14:59 IST");
    await page.keyboard.press("Home");
    await expect(slider).toHaveAttribute("aria-valuetext", "09:00 IST");
    // the timeline is a labelled section with its entries in reading order after the scrubber
    const tl = page.getByRole("region", { name: "Timeline" });
    await expect(tl.getByRole("listitem")).toHaveCount(6);
  });
});

test.describe("very long day", () => {
  test("3000 pings: renders quickly, every gap is listed and drawn, segments preserved", async ({ page }, info) => {
    await page.route("https://tile.openstreetmap.org/**", (r) => r.abort());
    await loginAs(page);
    const t = Date.now();
    await page.goto(`/routes?officer=${ids(info.project.name).officer}&date=${LONG_DAY}`);
    const map = page.getByRole("region", { name: /Route map/ });
    await expect(map.locator(".leaflet-overlay-pane path").first()).toBeVisible();
    expect(Date.now() - t).toBeLessThan(10_000);
    const labels = page.locator("li", { hasText: /^Location off / });
    await expect(labels).toHaveCount(6); // five 6-min holes + trailing to 15:00
    await expect(labels.first()).toHaveText(/\(6 min\)$/);
    await expect(map.locator(".leaflet-overlay-pane path[stroke-dasharray]")).toHaveCount(5); // trailing has no later visit
    await expect(map.locator(".leaflet-overlay-pane path[stroke='#14813a']")).toHaveCount(6);
    await noHorizontalScroll(page);
  });
});

// Last, so a failure here (serial mode) does not skip the cases above.
test.describe("params: inactive officer", () => {
  test("inactive officer's day: the route loads and the Employee select shows who is displayed", async ({ page }, info) => {
    const id = ids(info.project.name);
    await loginAs(page);
    await page.goto(`/routes?officer=${id.inactive}&date=${DAY}`);
    await expect(page.getByRole("heading", { level: 2, name: /Gone Officer/ })).toBeVisible();
    await expect(page.getByLabel("Employee")).toHaveValue(id.inactive);
  });
});
