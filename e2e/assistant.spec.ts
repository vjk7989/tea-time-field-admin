// T3.7f: chat panel on every admin page. Gemini is the canned server in e2e/fake-gemini-server.ts (GEMINI_FAKE_URL, E2E=1).
import { expect, test } from "@playwright/test";
import { axeClean, loginAs, shot } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const OFF_ORIGIN = `http://localhost:${Number(process.env.E2E_APP_PORT ?? "3200") + 1}`; // same app, no Gemini env

const SALES = {
  visits: 12,
  orders: 5,
  order_value: 123456,
  conversion: 0.4167,
  new_shops: 2,
  per_officer: [
    { officer_id: "00000000-0000-4000-8000-00000000b001", full_name: "Ravi Kumar", visits: 7, orders: 3, order_value: 80000, conversion: 0.43 },
    { officer_id: "00000000-0000-4000-8000-00000000b002", full_name: "Ravi Shankar", visits: 5, orders: 2, order_value: 43456, conversion: 0.4 },
  ],
};

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
}

// The stub is global across projects, so the cases that need it run on desktop only (Ravi Kumar / Ravi Shankar come from e2e/global-setup.ts).
test.beforeAll(async ({}, info) => {
  if (info.project.name !== "desktop") return;
  await post(`${FAKE}/__fake/rpc-stub/sales_summary`, { result: SALES });
});

const desktopOnly = () => test.skip(test.info().project.name !== "desktop", "needs the global rpc stub and seeded officers");

test("button opens a labelled dialog with four suggestions; axe clean", async ({ page }) => {
  await loginAs(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Ask" }).click();
  const dlg = page.getByRole("dialog", { name: "Ask the assistant" });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByRole("log")).toHaveAttribute("aria-live", "polite");
  await expect(dlg.getByRole("button", { name: /^(Total sales this month|Who is present today\?|Sales per person, last 3 months|How did Karthik do last week\?)$/ })).toHaveCount(4);
  await expect(dlg.getByRole("textbox")).toHaveAttribute("maxlength", "500");
  await axeClean(page);
  await shot(page, "assistant-open");
});

test("Escape closes the panel and focus returns to the button; focus stays inside while open", async ({ page }) => {
  await loginAs(page);
  await page.goto("/");
  const btn = page.getByRole("button", { name: "Ask" });
  await btn.focus();
  await page.keyboard.press("Enter");
  const dlg = page.getByRole("dialog");
  await expect(dlg).toBeVisible();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    expect(await dlg.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dlg).toBeHidden();
  await expect(btn).toBeFocused();
});

test("layout: full screen at 375, 380 px wide and at most 70vh at 1280; Enter sends, Shift+Enter adds a line", async ({ page }, info) => {
  await loginAs(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Ask" }).click();
  const box = await page.getByRole("dialog").boundingBox();
  const vp = page.viewportSize()!;
  if (info.project.name === "mobile") {
    expect(box).toMatchObject({ x: 0, y: 0, width: 375 });
    expect(Math.abs(box!.height - vp.height)).toBeLessThanOrEqual(1);
    const form = await page.locator("form", { has: page.getByRole("textbox") }).boundingBox();
    expect(Math.abs(form!.y + form!.height - vp.height)).toBeLessThanOrEqual(1); // input pinned to the bottom
  } else {
    expect(Math.round(box!.width)).toBe(380);
    expect(box!.height).toBeLessThanOrEqual(vp.height * 0.7 + 1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(vp.width);
  }
  const ta = page.getByRole("textbox");
  await ta.fill("line one");
  await ta.press("Shift+Enter");
  await ta.type("line two");
  await expect(ta).toHaveValue("line one\nline two");
  await expect(page.getByRole("log")).not.toContainText("line one"); // nothing sent yet
});

test("a free-form message gets the fake's reply, rendered as plain text, in the log", async ({ page }) => {
  await loginAs(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Ask" }).click();
  await page.getByRole("textbox").fill("hello <b>there</b>");
  await page.getByRole("textbox").press("Enter");
  const log = page.getByRole("log");
  await expect(log).toContainText("Hello from the fake assistant.");
  await expect(log).toContainText("hello <b>there</b>");
  expect(await log.locator("b").count()).toBe(0);
  await expect(page.getByRole("textbox")).toHaveValue("");
  await axeClean(page);
});

test("ambiguous name shows choice buttons that re-send their text", async ({ page }) => {
  desktopOnly();
  await loginAs(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Ask" }).click();
  await page.getByRole("textbox").fill("How did Ravi do last week?");
  await page.getByRole("textbox").press("Enter");
  const log = page.getByRole("log");
  await expect(log).toContainText("Which one did you mean");
  await expect(log.getByRole("button", { name: "Ravi Kumar" })).toBeVisible();
  await expect(log.getByRole("button", { name: "Ravi Shankar" })).toBeVisible();
  await log.getByRole("button", { name: "Ravi Kumar" }).click();
  // The click re-sent "Ravi Kumar" as a user message; the canned model asks again, so a second question appears and the first choices are spent.
  await expect(log.getByText("Which one did you mean")).toHaveCount(2);
  await expect(log.getByRole("button", { name: "Ravi Kumar" })).toHaveCount(1);
  await shot(page, "assistant-choices");
});

test("unknown name offers 'Show for all officers', which answers from sales_summary", async ({ page }) => {
  desktopOnly();
  await loginAs(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Ask" }).click();
  await page.getByRole("textbox").fill("How did Zzqx Nobody do this month?");
  await page.getByRole("textbox").press("Enter");
  const log = page.getByRole("log");
  await expect(log).toContainText("couldn't find an officer");
  await expect(log.getByRole("button", { name: "Cancel" })).toBeVisible();
  await log.getByRole("button", { name: "Show for all officers" }).click();
  await expect(log).toContainText("12 visits, 5 orders");
  await expect(log).toContainText("Ravi Kumar: 7 visits");
});

test("suggested question 'Total sales this month' is answered", async ({ page }) => {
  desktopOnly();
  await loginAs(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Ask" }).click();
  await page.getByRole("button", { name: "Total sales this month" }).click();
  await expect(page.getByRole("log")).toContainText("Here you go.");
});

const jsBodies = async (page: import("@playwright/test").Page, url: string) => {
  const bodies: Promise<string>[] = [];
  page.on("response", (r) => {
    if (r.request().resourceType() === "script") bodies.push(r.text().catch(() => ""));
  });
  await page.goto(url);
  await page.waitForLoadState("load");
  await page.waitForTimeout(1500);
  return Promise.all(bodies);
};

test("enabled: the button exists and its chunk loads", async ({ page }) => {
  await loginAs(page);
  const bodies = await jsBodies(page, "/");
  await expect(page.getByRole("button", { name: "Ask" })).toBeVisible();
  expect(bodies.some((b) => b.includes("Ask the assistant"))).toBe(true);
});

test("disabled: no button, no dialog, and no chunk containing the panel is loaded", async ({ page }) => {
  await loginAs(page);
  const bodies = await jsBodies(page, `${OFF_ORIGIN}/`);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask" })).toHaveCount(0);
  expect(bodies.length).toBeGreaterThan(0);
  expect(bodies.some((b) => b.includes("Ask the assistant") || b.includes("Try one of these"))).toBe(false);
  await axeClean(page);
});

test("on /routes the button sits above the Leaflet panes and the page keeps bottom room", async ({ page }) => {
  await loginAs(page);
  await page.goto("/routes");
  const btn = page.getByRole("button", { name: "Ask" });
  await expect(btn).toBeVisible();
  const z = await btn.evaluate((el) => Number(getComputedStyle(el).zIndex));
  expect(z).toBeGreaterThan(1000); // the highest Leaflet z-index is 1000 (controls)
  // A fake pane with Leaflet's highest z-index, placed right over the button, must not hide it.
  const covered = await btn.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const pane = document.createElement("div");
    pane.className = "leaflet-top";
    pane.style.cssText = `position:fixed;left:${r.left - 20}px;top:${r.top - 20}px;width:${r.width + 40}px;height:${r.height + 40}px;z-index:1000`;
    document.body.append(pane);
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    pane.remove();
    return hit !== el && !el.contains(hit);
  });
  expect(covered).toBe(false);
  const spare = await page.evaluate(() => {
    const last = document.querySelector("[aria-hidden=true].h-20")!;
    return last.getBoundingClientRect().height;
  });
  expect(spare).toBeGreaterThanOrEqual(64);
  await axeClean(page);
});
