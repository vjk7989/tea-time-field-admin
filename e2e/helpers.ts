import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;

/** Replace the fake Supabase state ({ users, tables, storage }). */
export async function seed(state: Record<string, unknown>) {
  const res = await fetch(`${FAKE}/__fake/seed`, { method: "POST", body: JSON.stringify(state) });
  if (!res.ok) throw new Error(`seed failed: ${res.status}`);
}

export async function reset() {
  await fetch(`${FAKE}/__fake/reset`, { method: "POST" });
}

/** Sign in through the login form (the page and its labels arrive with T1.5). */
export async function loginAs(page: Page, username: string, password = "password") {
  await page.goto("/login");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /sign in|log in/i }).click();
}

export async function noHorizontalScroll(page: Page) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
}

export async function axeClean(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(bad.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

/** Screenshot to test-results/screens/<project>/<name>.png for the visual audit. */
export async function shot(page: Page, name: string) {
  const dir = path.join("test-results", "screens", test.info().project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}
