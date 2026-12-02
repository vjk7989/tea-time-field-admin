// T1.13 edge cases over HTTP and in the browser: CSP on every response type, nonce freshness at volume,
// error-page leakage, the 900 px breakpoint, keyboard focus and the sign-out form.
import { expect, test, type APIResponse } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll } from "./helpers";

const SUPABASE_ORIGIN = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54339}`;

function directives(res: APIResponse) {
  const header = res.headers()["content-security-policy"];
  expect(header, `CSP on ${res.url()} (${res.status()})`).toBeTruthy();
  return new Map(
    header!
      .split(";")
      .map((p) => p.trim().split(/\s+/))
      .filter((p) => p[0])
      .map(([k, ...v]) => [k!, v] as const),
  );
}

function nonceOf(res: APIResponse): string {
  const v = (directives(res).get("script-src") ?? []).find((s) => s.startsWith("'nonce-"));
  return /^'nonce-(.+)'$/.exec(v ?? "")![1]!;
}

function expectLockedCsp(res: APIResponse) {
  const d = directives(res);
  const all = [...d.values()].flat();
  expect(all).not.toContain("'unsafe-inline'");
  expect(all).not.toContain("'unsafe-eval'");
  expect(all).not.toContain("*");
  expect(d.get("object-src")).toEqual(["'none'"]);
  expect(d.get("base-uri")).toEqual(["'none'"]);
  expect(d.get("form-action")).toEqual(["'self'"]);
  expect(d.get("frame-ancestors")).toEqual(["'none'"]);
  expect(d.get("connect-src")).toEqual(["'self'"]);
  expect(d.get("img-src")).toEqual(["'self'", "data:", "blob:", "https://tile.openstreetmap.org", SUPABASE_ORIGIN]);
  expect(d.get("media-src")).toEqual([SUPABASE_ORIGIN]);
}

// The HTTP-level tests do not depend on the viewport; run them once.
test.describe("CSP over HTTP", () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "server output is viewport-independent"));

  test("1000 requests: every nonce is 16 random bytes, base64, and never repeats", async ({ request }) => {
    test.setTimeout(180_000);
    const seen = new Set<string>();
    for (let batch = 0; batch < 50; batch++) {
      const res = await Promise.all(Array.from({ length: 20 }, () => request.head("/")));
      for (const r of res) {
        const n = nonceOf(r);
        expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
        expect(seen.has(n), `nonce reused: ${n}`).toBe(false);
        seen.add(n);
      }
    }
    expect(seen.size).toBe(1000);
  });

  for (const path of ["/", "/this-page-does-not-exist"]) {
    test(`${path}: every <script> and inline <style> carries this response's nonce, no other nonce appears`, async ({ request }) => {
      const res = await request.get(path);
      const nonce = nonceOf(res);
      const html = await res.text();
      const scripts = html.match(/<script\b[^>]*>/g) ?? [];
      expect(scripts.length).toBeGreaterThan(0);
      for (const tag of scripts) expect(tag, tag).toContain(`nonce="${nonce}"`);
      for (const tag of html.match(/<style\b[^>]*>/g) ?? []) expect(tag, tag).toContain(`nonce="${nonce}"`);
      const other = [...html.matchAll(/nonce="([^"]*)"/g)].map((m) => m[1]).filter((n) => n !== nonce);
      expect(other).toEqual([]);
      expect(html).not.toMatch(/\son[a-z]+=["']/i); // no inline event handlers
    });
  }

  test("locked production directives on 200 and 404", async ({ request }) => {
    for (const path of ["/", "/nope", "/employees/does/not/exist"]) expectLockedCsp(await request.get(path));
  });

  test("CSP on non-GET methods (HEAD, POST, OPTIONS)", async ({ request }) => {
    expectLockedCsp(await request.head("/"));
    expectLockedCsp(await request.post("/", { data: "x", headers: { "content-type": "text/plain" }, maxRedirects: 0 }));
    expectLockedCsp(await request.fetch("/", { method: "OPTIONS", maxRedirects: 0 }));
  });

  test("CSP on a redirect response (trailing-slash normalisation)", async ({ request }) => {
    test.fixme(true, "accepted: Next trailing-slash redirect has no body (ADR-027)");
    const res = await request.get("/this-page-does-not-exist/", { maxRedirects: 0 });
    expect([301, 307, 308]).toContain(res.status());
    expectLockedCsp(res);
  });

  // The matcher excludes `icons|fonts|favicon` as a bare prefix, so any HTML route that merely starts with those
  // letters would render without a CSP. Only the real asset folders should be excluded.
  for (const path of ["/iconsx", "/fonts-and-more", "/favicons-admin", "/_next/staticx"]) {
    test(`CSP on an HTML 404 whose path only starts with an excluded prefix: ${path}`, async ({ request }) => {
      const res = await request.get(path);
      expect(res.status()).toBe(404);
      expect(res.headers()["content-type"]).toContain("text/html");
      expectLockedCsp(res);
    });
  }

  // Posted to /login: anonymous POSTs to admin pages are redirected to /login before Next sees the action id.
  test("an unknown Server Action id error response leaks no stack, message or path and still sends the headers", async ({ request }) => {
    const res = await request.post("/login", {
      headers: { "next-action": "0".repeat(40), "content-type": "text/plain;charset=UTF-8", origin: `http://localhost:${process.env.E2E_APP_PORT || 3200}` },
      data: "[]",
      maxRedirects: 0,
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    const body = await res.text();
    expect(body).not.toMatch(/\bat \S+ \(|node_modules|[A-Z]:\\|\/srv\/|webpack-internal|\.tsx?:\d+/);
    expect(res.headers()["x-frame-options"]).toBe("DENY");
    expect(res.headers()["cache-control"] ?? "").toContain("no-store");
    expectLockedCsp(res);
  });

  test("the 404 page shows only generic text (no stack, no digest-less error detail)", async ({ request }) => {
    const res = await request.get("/this-page-does-not-exist?q=<script>alert(1)</script>");
    expect(res.status()).toBe(404);
    const body = await res.text();
    expect(body).toContain("Page not found");
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).not.toMatch(/\bat \S+ \(|node_modules|webpack-internal/);
  });

  test("the nonce is never exposed in a response header", async ({ request }) => {
    const res = await request.get("/");
    expect(res.headers()["x-nonce"]).toBeUndefined();
  });

  test("a client-supplied x-nonce or CSP request header cannot pin the nonce", async ({ request }) => {
    const res = await request.get("/", { headers: { "x-nonce": "AAAAAAAAAAAAAAAAAAAAAA==", "content-security-policy": "script-src *" } });
    expect(nonceOf(res)).not.toBe("AAAAAAAAAAAAAAAAAAAAAA==");
    const html = await res.text();
    expect(html).not.toContain('nonce="AAAAAAAAAAAAAAAAAAAAAA=="');
    expectLockedCsp(res);
  });
});

test("the 404 page runs under its CSP with no violations", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply)/i.test(m.text())) violations.push(m.text());
  });
  await page.goto("/this-page-does-not-exist");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  expect(violations).toEqual([]);
});

// 'strict-dynamic' trusts scripts created by already-trusted script, so test what the policy must still block:
// inline event handlers and a nonce-less <script> parsed from markup.
test("inline event handlers and a nonce-less parsed <script> are blocked by the CSP", async ({ page }) => {
  await loginAs(page);
  await page.goto("/");
  const ran = await page.evaluate(async () => {
    const w = window as unknown as { __h?: boolean; __p?: boolean };
    w.__h = false;
    w.__p = false;
    const b = document.createElement("button");
    b.setAttribute("onclick", "window.__h = true");
    document.body.appendChild(b);
    b.click();
    const f = document.createElement("iframe");
    f.srcdoc = "<script>parent.__p = true</script>";
    document.body.appendChild(f);
    await new Promise((r) => setTimeout(r, 300));
    return { handler: w.__h, parsed: w.__p };
  });
  expect(ran).toEqual({ handler: false, parsed: false });
});

// ---- sidebar / tab row ---------------------------------------------------------------------------
test.describe("sidebar shell", () => {
  test.beforeEach(async ({ page }) => loginAs(page));

  test("exactly one link is aria-current, and it is Overview on /", async ({ page }) => {
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Admin" });
    await expect(nav.locator("[aria-current]")).toHaveCount(1);
    await expect(nav.locator('[aria-current="page"]')).toHaveText("Overview");
    await expect(nav.getByRole("link")).toHaveCount(6);
    const hrefs = await nav.getByRole("link").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
    expect(hrefs).toEqual(["/", "/employees", "/routes", "/visits", "/reports", "/analytics"]);
  });

  test("899 px is a tab row, 900 px is a sidebar; no horizontal page scroll at either", async ({ page }) => {
    for (const [width, rows] of [
      [899, 1],
      [900, 6],
    ] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");
      const tops = await page
        .getByRole("navigation", { name: "Admin" })
        .getByRole("link")
        .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect(new Set(tops).size, `${width}px`).toBe(rows);
      await noHorizontalScroll(page);
    }
  });

  test("at 320 px (narrowest phone) the tab row scrolls inside itself, the page does not", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto("/");
    await noHorizontalScroll(page);
    const nav = page.getByRole("navigation", { name: "Admin" });
    const overflowX = await nav.evaluate((el) => getComputedStyle(el).overflowX);
    expect(["auto", "scroll"]).toContain(overflowX);
  });

  test("every nav link and the sign-out button is at least 44 px tall", async ({ page }) => {
    await page.goto("/");
    const targets = page.getByRole("navigation", { name: "Admin" }).getByRole("link").or(page.getByRole("button", { name: "Sign out" }));
    for (const box of await targets.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))) {
      expect(box).toBeGreaterThanOrEqual(44);
    }
  });

  test("keyboard: Tab reaches the nav links in order with a visible focus outline", async ({ page }) => {
    await page.goto("/");
    const labels: string[] = [];
    for (let i = 0; i < 12 && labels.length < 7; i++) {
      await page.keyboard.press("Tab");
      const info = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const cs = getComputedStyle(el);
        return { text: el.textContent?.trim() ?? "", visible: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 };
      });
      if (!info) continue;
      expect(info.visible, `focus outline on "${info.text}"`).toBe(true);
      labels.push(info.text);
    }
    expect(labels.slice(0, 7)).toEqual(["Overview", "Employees", "Routes", "Visits", "Daily reports", "Analytics", "Sign out"]);
  });

  test("axe clean at the 899 px breakpoint edge", async ({ page }) => {
    await page.setViewportSize({ width: 899, height: 800 });
    await page.goto("/");
    await axeClean(page);
  });

  test("sign-out is a POST form", async ({ page }) => {
    await page.goto("/");
    const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Sign out" }) });
    await expect(form).toHaveCount(1);
    expect((await form.getAttribute("method"))?.toLowerCase()).toBe("post");
    await expect(page.getByRole("link", { name: /sign out/i })).toHaveCount(0); // never a GET link
  });

  // §2.3/§2.4: logout is a Server Action (Origin-checked by Next). A plain <form action="/logout"> to a route that
  // does not exist is neither a Server Action nor token-protected.
  test("sign-out submits to a Server Action or carries a CSRF token", async ({ page }) => {
    await page.goto("/");
    const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Sign out" }) });
    const hidden = await form.locator('input[type="hidden"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).name));
    expect(hidden.some((n) => n.startsWith("$ACTION") || /csrf/i.test(n))).toBe(true);
  });
});
