// T3.7f edge cases in the browser: input (Enter/Shift+Enter, empty, 500/501, paste, IME, double send, busy), rendering
// (HTML as text, wrapping, live log), choices, error paths, the disabled app, focus/keyboard, layout at 375/1280, CSP.
// Every test that sends messages signs in as its own fresh admin: sendMessage rate-limits per admin id (20/min), and
// asha.admin is shared with e2e/assistant.spec.ts. The fake Gemini (e2e/fake-gemini-server.ts) is stateless and has no
// per-request 429/500/hang, so those replies are covered in tests/assistant-panel-edge.test.ts; here the Server Action
// response itself is intercepted (network error, HTTP 500, delay, and a rewritten reply for HTML/long/choice payloads).
import { expect, test, type Page, type Route } from "@playwright/test";
import { createCipheriv, randomBytes } from "node:crypto";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const OFF_ORIGIN = `http://localhost:${Number(process.env.E2E_APP_PORT ?? "3200") + 1}`;
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };
const PAGES = ["/", "/employees", "/routes", "/visits", "/reports", "/analytics"];
const HELLO = "Hello from the fake assistant.";
const mobile = () => test.info().project.name === "mobile";

let seq = 0;
/** A fresh active admin (fake GoTrue admin API; the fake's trigger stand-in adds the profile). */
async function freshAdmin(page: Page, tag: string) {
  const username = `pe.${tag}.${test.info().project.name}.${Date.now().toString(36)}${seq++}`;
  const res = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: { ...svc, "content-type": "application/json" },
    body: JSON.stringify({
      email: `${username}@users.field-assist.internal`,
      password: "password",
      app_metadata: { role: "admin" },
      user_metadata: { username, full_name: "Panel Edge" },
    }),
  });
  if (!res.ok) throw new Error(`create ${username}: ${res.status} ${await res.text()}`);
  await loginAs(page, username);
  return username;
}

const askBtn = (page: Page) => page.getByRole("button", { name: "Ask", exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Ask the assistant" });
const box = (page: Page) => dialog(page).getByRole("textbox", { name: "Your question" });
const log = (page: Page) => dialog(page).getByRole("log");
const botBubbles = (page: Page) => log(page).locator(".self-start > p");

async function open(page: Page, path = "/") {
  await page.goto(path);
  await askBtn(page).click();
  await expect(dialog(page)).toBeVisible();
}

const isAction = (r: { method(): string; headers(): Record<string, string> }) => r.method() === "POST" && !!r.headers()["next-action"];
/** Count Server Action POSTs on this page. */
function countActions(page: Page) {
  const c = { n: 0 };
  page.on("request", (r) => {
    if (isAction(r)) c.n++;
  });
  return c;
}
/** Intercept Server Action POSTs; other requests pass through. */
async function onAction(page: Page, fn: (route: Route) => Promise<void>) {
  await page.route("**/*", async (route) => {
    if (isAction(route.request())) return fn(route);
    return route.fallback();
  });
}
/** Replace the fake's canned reply inside the real RSC response with `reply`. */
async function rewriteReply(page: Page, reply: { text: string; choices?: { label: string; text: string }[] }) {
  await onAction(page, async (route) => {
    const r = await route.fetch();
    const body = await r.text();
    const canned = JSON.stringify({ text: HELLO });
    if (!body.includes(canned)) throw new Error(`canned reply not found in action response: ${body.slice(0, 300)}`);
    await route.fulfill({ response: r, body: body.replace(canned, JSON.stringify(reply)) });
  });
}
async function sendText(page: Page, text: string) {
  await box(page).fill(text);
  await box(page).press("Enter");
}

// ---------------------------------------------------------------- input
test.describe("input", () => {
  test("Enter sends, Shift+Enter adds a newline and the multi-line message keeps its lines", async ({ page }) => {
    await freshAdmin(page, "enter");
    await open(page);
    const c = countActions(page);
    await box(page).fill("first line");
    await box(page).press("Shift+Enter");
    await box(page).pressSequentially("second line");
    expect(c.n).toBe(0);
    await box(page).press("Enter");
    await expect(log(page)).toContainText(HELLO);
    const mine = log(page).locator(".self-end > p").first();
    expect(await mine.innerText()).toContain("first line\nsecond line");
    await expect(box(page)).toHaveValue("");
    expect(c.n).toBe(1);
  });

  test("empty, whitespace-only and newline-only input never sends; Send stays disabled", async ({ page }) => {
    await freshAdmin(page, "empty");
    await open(page);
    const c = countActions(page);
    const send = dialog(page).getByRole("button", { name: "Send" });
    await expect(send).toBeDisabled();
    await box(page).press("Enter");
    for (const v of ["   ", "\t\t", " \n \n "]) {
      await box(page).fill(v);
      await expect(send).toBeDisabled();
      await box(page).press("End");
      await box(page).press("Enter");
    }
    await page.waitForTimeout(300);
    expect(c.n).toBe(0);
    await expect(log(page).locator(".self-end")).toHaveCount(0);
    await expect(dialog(page).getByText("Try one of these:")).toBeVisible(); // suggestions still offered
  });

  test("maxLength: 500 typed is kept, the 501st is dropped, a 600-char paste is truncated, and 500 sends fine", async ({ page }) => {
    await freshAdmin(page, "max");
    await open(page);
    await box(page).fill("");
    await box(page).focus();
    await page.keyboard.insertText("a".repeat(499));
    await page.keyboard.type("b");
    await expect(box(page)).toHaveValue("a".repeat(499) + "b");
    await page.keyboard.type("c"); // 501st
    expect((await box(page).inputValue()).length).toBe(500);
    await box(page).fill("");
    await box(page).focus();
    await page.keyboard.insertText("x".repeat(600)); // paste-like insertion honours maxlength
    expect((await box(page).inputValue()).length).toBe(500);
    await box(page).press("Enter");
    await expect(log(page)).toContainText(HELLO);
    await expect(log(page)).not.toContainText("1 to 500 characters");
  });

  test("Enter while an IME composition is active does not send", async ({ page }) => {
    await freshAdmin(page, "ime");
    await open(page);
    const c = countActions(page);
    await box(page).fill("namaste");
    await box(page).evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true }));
    });
    await page.waitForTimeout(300);
    expect(c.n).toBe(0);
    await expect(box(page)).toHaveValue("namaste");
    await expect(log(page).locator(".self-end")).toHaveCount(0);
  });

  test("double Enter while a reply is pending makes one request; Send is disabled and 'Thinking…' shows meanwhile", async ({ page }) => {
    await freshAdmin(page, "double");
    await open(page);
    const c = countActions(page);
    await onAction(page, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await box(page).fill("one");
    await box(page).press("Enter");
    await box(page).press("Enter");
    await expect(log(page).getByText("Thinking…")).toBeVisible();
    await expect(dialog(page).getByRole("button", { name: "Send" })).toBeDisabled();
    await box(page).fill("typed while waiting");
    await box(page).press("Enter"); // dropped while pending, and the draft is kept
    await expect(box(page)).toHaveValue("typed while waiting");
    await expect(log(page)).toContainText(HELLO);
    await expect(log(page).getByText("Thinking…")).toHaveCount(0);
    expect(c.n).toBe(1);
    await expect(log(page).locator(".self-end")).toHaveCount(1);
  });
});

// ---------------------------------------------------------------- rendering
test.describe("rendering", () => {
  const EVIL = `<script>window.__pe=1</script><img src=x onerror="window.__pe=2"> **bold** <b>b</b> [link](http://evil.example) &amp;`;

  test("HTML and markdown in the user's text and in the reply render as literal text", async ({ page }) => {
    await freshAdmin(page, "xss");
    await open(page);
    await rewriteReply(page, { text: `reply: ${EVIL}` });
    await sendText(page, EVIL);
    await expect(log(page)).toContainText(`reply: ${EVIL}`);
    await expect(log(page)).toContainText(EVIL);
    expect(await log(page).locator("script, img, b, a, strong").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __pe?: number }).__pe)).toBeUndefined();
  });

  test("a long reply and long unbroken words wrap: no horizontal scroll in the log or the page", async ({ page }) => {
    await freshAdmin(page, "wrap");
    await open(page);
    await rewriteReply(page, { text: `${"Sales were steady across the region. ".repeat(80)}${"W".repeat(400)}` });
    await sendText(page, "z".repeat(300));
    await expect(botBubbles(page)).toHaveCount(1);
    const m = await log(page).evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    expect(m.sw, "log scrolls horizontally").toBeLessThanOrEqual(m.cw + 1);
    for (const b of await log(page).locator("p").all()) {
      const r = (await b.boundingBox())!;
      const l = (await log(page).boundingBox())!;
      expect(r.x + r.width).toBeLessThanOrEqual(l.x + l.width + 1);
    }
    await noHorizontalScroll(page);
  });

  test("each reply is appended inside the polite live log, in order", async ({ page }) => {
    await freshAdmin(page, "live");
    await open(page);
    await expect(log(page)).toHaveAttribute("aria-live", "polite");
    for (let i = 1; i <= 3; i++) {
      await sendText(page, `question ${i}`);
      await expect(botBubbles(page)).toHaveCount(i);
    }
    await expect(log(page)).toHaveAttribute("aria-live", "polite");
    const texts = await log(page).locator(".self-end > p, .self-start > p").allInnerTexts();
    expect(texts.map((t) => t.replace(/^(You|Assistant):\s*/, ""))).toEqual(["question 1", HELLO, "question 2", HELLO, "question 3", HELLO]);
  });
});

// ---------------------------------------------------------------- choices
test.describe("choices", () => {
  test("five choices, HTML names shown literally; a click re-sends the choice's text and spends the old buttons", async ({ page }) => {
    await freshAdmin(page, "choices");
    await open(page);
    const names = [`<img src=x onerror="window.__pc=1">Ravi`, "Ravi <b>Kumar</b>", "Ravi & Sons", "Ravi \"Q\" Shankar", "Ravi Iyer"];
    await rewriteReply(page, { text: "Which one did you mean?", choices: names.map((n) => ({ label: n, text: n })) });
    await sendText(page, "Which officer?"); // no "ravi": the fake would answer with real choices
    const btns = log(page).getByRole("button");
    await expect(btns).toHaveCount(5);
    expect(await btns.allInnerTexts()).toEqual(names);
    expect(await log(page).locator("img, b").count()).toBe(0);
    await page.unrouteAll({ behavior: "wait" });
    await btns.nth(0).click();
    await expect(log(page).locator(".self-end > p").nth(1)).toContainText(names[0]!);
    await expect(botBubbles(page)).toHaveCount(2);
    for (const n of names) await expect(log(page).getByRole("button", { name: n, exact: true })).toHaveCount(0); // spent
    expect(await page.evaluate(() => (window as unknown as { __pc?: number }).__pc)).toBeUndefined();
  });

  test("two officers with the same display name both get a button", async ({ page }) => {
    await freshAdmin(page, "dupe");
    await open(page);
    await rewriteReply(page, { text: "Which one did you mean?", choices: [{ label: "Ravi Kumar", text: "Ravi Kumar" }, { label: "Ravi Kumar", text: "Ravi Kumar" }] });
    await sendText(page, "Which one?");
    await expect(log(page).getByRole("button", { name: "Ravi Kumar" })).toHaveCount(2);
  });

  test("unknown name: 'Cancel' re-sends Cancel, gets 'OK, cancelled.' and removes the choices", async ({ page }) => {
    await freshAdmin(page, "cancel");
    await open(page);
    await sendText(page, "How did Zzqx Nobody do?");
    await expect(log(page)).toContainText("couldn't find an officer");
    await log(page).getByRole("button", { name: "Cancel" }).click();
    await expect(log(page)).toContainText("OK, cancelled.");
    await expect(log(page).locator(".self-end > p").last()).toContainText("Cancel");
    await expect(log(page).getByRole("button")).toHaveCount(0);
    await sendText(page, "anything else");
    await expect(botBubbles(page)).toHaveCount(3);
  });

  test("unknown name: 'Show for all officers' re-sends its text and gets a further reply; the buttons are spent", async ({ page }) => {
    await freshAdmin(page, "all");
    await open(page);
    await sendText(page, "How did Zzqx Nobody do this month?");
    await log(page).getByRole("button", { name: "Show for all officers" }).click();
    await expect(log(page).locator(".self-end > p").last()).toContainText("Show for all officers");
    await expect(botBubbles(page)).toHaveCount(2);
    await expect(log(page).getByRole("button", { name: /Show for all officers|Cancel/ })).toHaveCount(0);
  });
});

// ---------------------------------------------------------------- errors
test.describe("errors", () => {
  test("a network error shows a retry message and the panel stays usable", async ({ page }) => {
    await freshAdmin(page, "net");
    await open(page);
    await onAction(page, (route) => route.abort("failed"));
    await sendText(page, "first");
    await expect(log(page)).toContainText("Something went wrong. Try again.");
    await page.unrouteAll({ behavior: "wait" });
    await expect(box(page)).toBeEnabled();
    await sendText(page, "second");
    await expect(log(page)).toContainText(HELLO);
    await expect(dialog(page)).toBeVisible();
  });

  test("an HTTP 500 from the action shows a retry message and the panel stays usable", async ({ page }) => {
    await freshAdmin(page, "h500");
    await open(page);
    await onAction(page, (route) => route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" }));
    await sendText(page, "first");
    await expect(log(page)).toContainText("Something went wrong. Try again.");
    await expect(page).toHaveURL(/\/$/); // no error page navigation
    await page.unrouteAll({ behavior: "wait" });
    await sendText(page, "second");
    await expect(log(page)).toContainText(HELLO);
  });

  test("the 21st message in a minute is refused with the rate-limit text; the panel stays usable", async ({ page }) => {
    test.setTimeout(180_000);
    await freshAdmin(page, "rl");
    await open(page);
    for (let i = 1; i <= 20; i++) {
      await sendText(page, `m${i}`);
      await expect(botBubbles(page)).toHaveCount(i);
    }
    await expect(log(page)).not.toContainText("Too many messages");
    await sendText(page, "m21");
    await expect(botBubbles(page)).toHaveCount(21);
    await expect(botBubbles(page).last()).toContainText("Too many messages. Wait a minute and try again.");
    await expect(box(page)).toBeEnabled();
    await box(page).fill("still typing");
    await expect(dialog(page).getByRole("button", { name: "Send" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await askBtn(page).click();
    await expect(botBubbles(page)).toHaveCount(21);
  });
});

// ---------------------------------------------------------------- disabled
test.describe("assistant disabled (no Gemini env)", () => {
  test("no button, no spacer and no panel chunk on any admin page, including after soft navigation", async ({ page }) => {
    await loginAs(page);
    const scripts: Promise<string>[] = [];
    const urls: string[] = [];
    page.on("response", (r) => {
      if (r.request().resourceType() === "script") {
        urls.push(r.url());
        scripts.push(r.text().catch(() => ""));
      }
    });
    for (const p of PAGES) {
      await page.goto(`${OFF_ORIGIN}${p}`);
      await page.waitForLoadState("load");
      await expect(askBtn(page), p).toHaveCount(0);
      await expect(page.locator('[aria-hidden="true"].h-20'), `${p}: spacer`).toHaveCount(0);
    }
    if (!mobile()) {
      await page.getByRole("link", { name: "Overview" }).click();
      await page.waitForURL(`${OFF_ORIGIN}/`);
    }
    await page.waitForTimeout(1000);
    const bodies = await Promise.all(scripts);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => /assistant-panel/i.test(u))).toEqual([]);
    expect(bodies.filter((b) => /Ask the assistant|Try one of these|Your question/.test(b)).length).toBe(0);
  });

  test("the page's last content ends where the shell does: no blank band at the bottom", async ({ page }) => {
    await loginAs(page);
    await page.goto(`${OFF_ORIGIN}/`);
    // The page's own content is the column's last child: no spacer or other trailing element is left behind.
    // (A geometric check is not used: the grid row stretches to the viewport when a page is shorter than it.)
    const tail = await page.evaluate(() => {
      const col = document.querySelector('[data-slot="sidebar-shell"] > div')!;
      return { tag: col.lastElementChild?.tagName, spacers: col.querySelectorAll(':scope > [aria-hidden="true"]').length };
    });
    expect(tail).toEqual({ tag: "MAIN", spacers: 0 });
  });
});

// ---------------------------------------------------------------- focus and keyboard
test.describe("focus and keyboard", () => {
  test("Tab order inside the panel: Close, the 4 suggestions, the textarea, then wraps; Shift+Tab wraps back", async ({ page }) => {
    await loginAs(page);
    await open(page);
    const name = () =>
      page.evaluate(() => {
        const a = document.activeElement as HTMLElement;
        return a.getAttribute("aria-label") ?? a.textContent?.trim() ?? a.tagName;
      });
    const seen: string[] = [await name()];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      seen.push(await name());
    }
    expect(seen).toEqual(["Close", "Total sales this month", "Who is present today?", "Sales per person, last 3 months", "How did Karthik do last week?", "Your question", "Close"]);
    await page.keyboard.press("Shift+Tab");
    expect(await name()).toBe("Your question");
  });

  test("reopening keeps the conversation; Esc returns focus to Ask; soft navigation keeps it too", async ({ page }) => {
    await freshAdmin(page, "reopen");
    await open(page);
    await sendText(page, "keep me");
    await expect(log(page)).toContainText(HELLO);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toBeHidden();
    await expect(askBtn(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(log(page)).toContainText("keep me");
    await expect(dialog(page).getByText("Try one of these:")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "Employees" }).click();
    await page.waitForURL(/\/employees$/);
    await askBtn(page).click();
    await expect(log(page)).toContainText("keep me");
  });

  test("while open, the page behind is inert: the sidebar links cannot be reached or clicked", async ({ page }) => {
    await loginAs(page);
    await open(page);
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      expect(await dialog(page).evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    await expect(askBtn(page)).toBeHidden(); // aria-hidden behind the modal; not in the accessibility tree
  });
});

// ---------------------------------------------------------------- layout
test.describe("layout", () => {
  test("mobile: full screen, the input stays visible when the on-screen keyboard shrinks the viewport", async ({ page }) => {
    test.skip(!mobile(), "375 px only");
    await loginAs(page);
    await open(page);
    for (const h of [812, 500, 360]) {
      await page.setViewportSize({ width: 375, height: h });
      await page.waitForTimeout(200);
      const d = (await dialog(page).boundingBox())!;
      expect(Math.round(d.width)).toBe(375);
      expect(Math.abs(d.height - h), `dialog height at ${h}`).toBeLessThanOrEqual(1);
      const t = (await box(page).boundingBox())!;
      expect(t.y + t.height, `textarea bottom at ${h}`).toBeLessThanOrEqual(h);
      expect(t.y).toBeGreaterThanOrEqual(0);
      await expect(box(page)).toBeInViewport();
    }
  });

  test("desktop: 380 px wide and at most 70vh even with a long conversation; the input stays visible and the log scrolls", async ({ page }) => {
    test.skip(mobile(), "1280 px only");
    await freshAdmin(page, "tall");
    await open(page);
    await rewriteReply(page, { text: "Line of reply text.\n".repeat(60) });
    await sendText(page, "long one");
    await expect(botBubbles(page)).toHaveCount(1);
    const vp = page.viewportSize()!;
    const d = (await dialog(page).boundingBox())!;
    expect(Math.round(d.width)).toBe(380);
    expect(d.height).toBeLessThanOrEqual(vp.height * 0.7 + 1);
    expect(d.y + d.height).toBeLessThanOrEqual(vp.height);
    await expect(box(page)).toBeInViewport();
    const s = await log(page).evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight, top: el.scrollTop }));
    expect(s.sh).toBeGreaterThan(s.ch);
    expect(s.top + s.ch).toBeGreaterThanOrEqual(s.sh - 20); // scrolled to the newest message (log has 16 px bottom padding)
  });

  test("/routes: the button is the topmost element at its centre over the real Leaflet map; axe clean with the panel open", async ({ page }) => {
    await loginAs(page);
    await page.goto("/routes");
    await expect(askBtn(page)).toBeVisible();
    const top = await askBtn(page).evaluate((el) => {
      const r = el.getBoundingClientRect();
      const panes = [...document.querySelectorAll<HTMLElement>(".leaflet-pane, .leaflet-control-container > div")].map((p) => Number(getComputedStyle(p).zIndex) || 0);
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { onTop: hit === el || el.contains(hit), maxPane: Math.max(0, ...panes), z: Number(getComputedStyle(el).zIndex) };
    });
    expect(top.onTop).toBe(true);
    expect(top.z).toBeGreaterThan(top.maxPane);
    await askBtn(page).click();
    await expect(dialog(page)).toBeVisible();
    await axeClean(page);
  });

  test.describe("/visits", () => {
    const day = () => new Date(Date.now() + 330 * 60_000 - (mobile() ? 62 : 63) * 86_400_000).toISOString().slice(0, 10);
    const id = (n: number) => `00000000-0000-4000-8000-${mobile() ? "5d" : "5c"}${n.toString(16).padStart(10, "0")}`;
    const LAST = "Panel Edge Last Row Stores";

    test.beforeEach(async () => {
      const d = day();
      const k = process.env.E2E_DATA_KEY!;
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", Buffer.from(k, "base64"), iv);
      const ct = Buffer.concat([c.update("9443000000", "utf8"), c.final(), c.getAuthTag()]);
      const phone = `v1.${iv.toString("base64url")}.${ct.toString("base64url")}`;
      const rows = Array.from({ length: 30 }, (_, i) => ({
        id: id(i),
        officer_id: "00000000-0000-4000-8000-000000000002",
        officer_name: "Meenakshi Sundaram",
        work_date: d,
        area: "Adyar",
        outcome: "order",
        order_value: 100 + i,
        order_notes: null,
        not_converted_reason: null,
        audio_path: null,
        lat: 13.0067,
        lng: 80.2573,
        created_at: new Date(Date.parse(`${d}T08:00:00+05:30`) + i * 60_000).toISOString(),
        shop_name: i === 29 ? LAST : `Panel Edge Stores ${i}`,
        shopkeeper_name: "Ganesan",
        phone_enc: phone,
      }));
      // Idempotent: the fake's REST insert appends, so skip if this project's rows are already there (retries).
      const have = await fetch(`${FAKE}/rest/v1/visits_v?id=eq.${id(0)}&select=id`, { headers: svc }).then((r) => r.json() as Promise<unknown[]>);
      if (have.length) return;
      const res = await fetch(`${FAKE}/rest/v1/visits_v`, {
        method: "POST",
        headers: { ...svc, "content-type": "application/json", prefer: "return=minimal" },
        body: JSON.stringify(rows),
      });
      if (!res.ok) throw new Error(`insert visits_v: ${res.status}`);
    });

    test("scrolled to the bottom, the last row is not under the button; axe clean with the panel open", async ({ page }) => {
      await loginAs(page);
      await page.goto(`/visits?date=${day()}`);
      const last = page.getByRole("link", { name: LAST }).first();
      await expect(last).toBeVisible();
      await expect(askBtn(page)).toBeVisible(); // the spacer arrives with the lazy panel chunk; measure after it
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(200);
      const lastRow = last.locator("xpath=ancestor-or-self::*[self::tr or self::li or @role='row'][1]");
      const target = (await lastRow.count()) ? lastRow : last;
      const r = (await target.boundingBox())!;
      const b = (await askBtn(page).boundingBox())!;
      const overlapX = r.x < b.x + b.width && b.x < r.x + r.width;
      if (overlapX) expect(r.y + r.height, "last row bottom vs button top").toBeLessThanOrEqual(b.y);
      await askBtn(page).click();
      await expect(dialog(page)).toBeVisible();
      await axeClean(page);
    });

    test("with a visit drawer open, the Ask button does not float over the drawer", async ({ page }) => {
      await loginAs(page);
      await page.goto(`/visits?date=${day()}`);
      await page.getByRole("link", { name: LAST }).first().click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();
      await page.waitForTimeout(400);
      const hit = await page.evaluate(() => {
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Ask")!;
        const r = btn.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { coveredByAsk: !!el && (el === btn || btn.contains(el)) };
      });
      expect(hit.coveredByAsk, "the Ask button paints over the open drawer").toBe(false);
    });
  });
});

// ---------------------------------------------------------------- CSP
test("no CSP violations when opening the panel on every admin page and sending a message", async ({ page }) => {
  test.setTimeout(120_000);
  await freshAdmin(page, "csp");
  const seen: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply|connect)/i.test(m.text())) seen.push(m.text());
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      ((window as unknown as { __csp?: string[] }).__csp ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  for (const p of PAGES) {
    await open(page, p);
    if (p === "/") {
      await sendText(page, "hello");
      await expect(log(page)).toContainText(HELLO);
    }
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toBeHidden();
    const v = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
    expect(v, p).toEqual([]);
  }
  expect(seen).toEqual([]);
});
