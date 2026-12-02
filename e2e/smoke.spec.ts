import { expect, test, type APIRequestContext } from "@playwright/test";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const SUPABASE_ORIGIN = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;
/** Secret variable names from §2.1 that must never reach a browser. */
const SECRET_NAMES = ["SUPABASE_SERVICE_ROLE_KEY", "CSRF_SECRET", "FIELD_ASSIST_DATA_KEY", "FIELD_ASSIST_HASH_KEY"];
const PAGES = ["/", "/this-page-does-not-exist"];

test("home renders on both projects", async ({ page }) => {
  await loginAs(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Field Assist Admin" })).toBeVisible();
  await noHorizontalScroll(page);
  await axeClean(page);
  await shot(page, "smoke-home");
});

test("navigation: sidebar at 1280, tab row at 375, six links, current page marked", async ({ page }, info) => {
  await loginAs(page);
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Admin" });
  await expect(nav.getByRole("link")).toHaveText(["Overview", "Employees", "Routes", "Visits", "Daily reports", "Analytics"]);
  await expect(nav.getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
  const tops = await nav.getByRole("link").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
  if (info.project.name === "desktop") {
    await expect(nav).toBeVisible();
    expect(new Set(tops).size).toBe(6); // stacked vertically
  } else {
    expect(new Set(tops).size).toBe(1); // one row
  }
  await noHorizontalScroll(page);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
});

// ---- §2.13 projects: 375 and 1280 ------------------------------------------------------------------
test("viewport is 375 (mobile) or 1280 (desktop) and nothing scrolls sideways", async ({ page }, info) => {
  await loginAs(page);
  const expected = info.project.name === "mobile" ? 375 : 1280;
  expect(page.viewportSize()?.width).toBe(expected);
  for (const path of PAGES) {
    await page.goto(path);
    expect(await page.evaluate(() => window.innerWidth)).toBe(expected);
    await noHorizontalScroll(page);
  }
});

test("the not-found page has no serious or critical axe violations", async ({ page }) => {
  await page.goto("/this-page-does-not-exist");
  await axeClean(page);
  await shot(page, "smoke-404");
});

// ---- §2.5 security headers ----------------------------------------------------------------------------
for (const path of PAGES) {
  test(`static security headers on ${path}`, async ({ request }) => {
    const res = await request.get(path, { maxRedirects: 0 });
    const h = res.headers();
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
    expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["permissions-policy"]).toBe("camera=(), microphone=(), geolocation=()");
    expect(h["cross-origin-opener-policy"]).toBe("same-origin");
    expect(h["cache-control"]).toContain("no-store");
    expect(h["x-powered-by"]).toBeUndefined();
  });
}

function cspOf(header: string | undefined) {
  expect(header, "content-security-policy header").toBeTruthy();
  const dirs = new Map<string, string[]>();
  for (const part of (header ?? "").split(";")) {
    const [name, ...vals] = part.trim().split(/\s+/);
    if (name) dirs.set(name.toLowerCase(), vals);
  }
  return dirs;
}

test("CSP: admin directives, frame-ancestors 'none', no unsafe-eval or unsafe-inline scripts", async ({ request }) => {
  const res = await request.get("/");
  const csp = cspOf(res.headers()["content-security-policy"]);
  expect(csp.get("default-src")).toEqual(["'none'"]);
  expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
  expect(csp.get("base-uri")).toEqual(["'none'"]);
  expect(csp.get("object-src")).toEqual(["'none'"]);
  expect(csp.get("form-action")).toEqual(["'self'"]);
  expect(csp.get("connect-src")).toEqual(["'self'"]);
  expect(csp.has("upgrade-insecure-requests")).toBe(true);
  const script = csp.get("script-src") ?? [];
  expect(script).toContain("'self'");
  expect(script).toContain("'strict-dynamic'");
  expect(script.some((v) => /^'nonce-[A-Za-z0-9+/=_-]{16,}'$/.test(v))).toBe(true);
  expect(script).not.toContain("'unsafe-eval'"); // next start is NODE_ENV=production
  expect(script).not.toContain("'unsafe-inline'");
  expect(csp.get("style-src")?.some((v) => v.startsWith("'nonce-"))).toBe(true);
  const img = csp.get("img-src") ?? [];
  for (const v of ["'self'", "data:", "blob:", "https://tile.openstreetmap.org", SUPABASE_ORIGIN]) expect(img).toContain(v);
  expect(csp.get("media-src")).toContain(SUPABASE_ORIGIN);
});

test("CSP nonce is fresh per request and matches every inline and external script", async ({ request }) => {
  const nonces: string[] = [];
  for (let i = 0; i < 2; i++) {
    const res = await request.get("/");
    const csp = cspOf(res.headers()["content-security-policy"]);
    const nonce = /^'nonce-(.+)'$/.exec((csp.get("script-src") ?? []).find((v) => v.startsWith("'nonce-")) ?? "")?.[1];
    expect(nonce).toBeTruthy();
    nonces.push(nonce!);
    const html = await res.text();
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag, tag).toContain(`nonce="${nonce}"`);
  }
  expect(nonces[0]).not.toBe(nonces[1]);
});

test("the page runs under its CSP with no violation reports", async ({ page }) => {
  await loginAs(page);
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) violations.push(m.text());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Field Assist Admin" })).toBeVisible();
  expect(violations).toEqual([]);
});

test("the app cannot be framed (X-Frame-Options and frame-ancestors on the 404 page too)", async ({ request }) => {
  const res = await request.get("/this-page-does-not-exist");
  expect(res.status()).toBe(404);
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(cspOf(res.headers()["content-security-policy"]).get("frame-ancestors")).toEqual(["'none'"]);
});

test("/_next/static assets are cacheable (no no-store) and still carry nosniff", async ({ request }) => {
  const html = await (await request.get("/")).text();
  const first = /\/_next\/static\/[^"'\s<>]+\.js/.exec(html)?.[0];
  expect(first).toBeTruthy();
  const res = await request.get(first!);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"] ?? "").not.toContain("no-store");
  expect(res.headers()["x-content-type-options"]).toBe("nosniff");
});

// ---- §2.1 no secret reaches the browser -----------------------------------------------------------------
async function crawl(request: APIRequestContext) {
  const bodies = new Map<string, string>();
  const queue: string[] = [...PAGES];
  const assetRe = /\/_next\/static\/[^"'\s<>()\\]+\.(?:js|css|json)/g;
  while (queue.length) {
    const url = queue.shift()!;
    if (bodies.has(url)) continue;
    const res = await request.get(url);
    const text = await res.text();
    bodies.set(url, text);
    for (const m of text.match(assetRe) ?? []) if (!bodies.has(m)) queue.push(m);
  }
  return bodies;
}

test("the service-role key and secret variable names never appear in HTML or /_next/static", async ({ request }, info) => {
  test.skip(info.project.name !== "desktop", "same server output for both projects");
  const bodies = await crawl(request);
  const js = [...bodies.keys()].filter((u) => u.endsWith(".js"));
  expect(js.length, "found /_next/static JS chunks").toBeGreaterThan(0);
  const needles = [FAKE_SERVICE_KEY, ...SECRET_NAMES];
  const hits: string[] = [];
  for (const [url, body] of bodies) for (const n of needles) if (body.includes(n)) hits.push(`${n} in ${url}`);
  expect(hits).toEqual([]);
});
