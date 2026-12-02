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

const DOMAIN = "users.field-assist.internal";
export const ADMIN = "asha.admin";
const account = (n: number, name: string, role: string | null, active = true) => {
  const id = `00000000-0000-4000-8000-00000000000${n}`;
  return {
    user: { id, email: `${name}@${DOMAIN}`, password: "password", app_metadata: role ? { role } : {}, user_metadata: {} },
    profile: { id, username: name, full_name: "Test Person", role: role ?? "admin", hq: null, active },
  };
};
const ACCOUNTS = [account(1, ADMIN, "admin"), account(2, "field.off", "officer"), account(3, "gone.adm", "admin", false), account(4, "norole", null)];

/** Seeded once by e2e/global-setup.ts; specs share it and must not re-seed (parallel workers). */
export const BASE_STATE = { users: ACCOUNTS.map((a) => a.user), tables: { profiles: ACCOUNTS.map((a) => a.profile) } };

/** Sign in through the login form (for the specs that test the form itself). */
export async function loginViaUi(page: Page, username = ADMIN, password = "password") {
  await page.goto("/login");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /sign in|log in/i }).click();
  await page.waitForURL((u) => u.pathname !== "/login"); // the session cookie is set once the redirect lands
}

const COOKIE = "__Host-fa-auth";
const CHUNK = 3180; // @supabase/ssr MAX_CHUNK_SIZE

/** Sign in without the form: fetch a session from the fake GoTrue and plant it as @supabase/ssr would write it. */
export async function loginAs(page: Page, username = ADMIN, password = "password") {
  const res = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: "canary-anon-key", "content-type": "application/json" },
    body: JSON.stringify({ email: `${username}@${DOMAIN}`, password }),
  });
  if (!res.ok) throw new Error(`token for ${username}: ${res.status}`);
  const value = `base64-${Buffer.from(JSON.stringify(await res.json())).toString("base64url")}`;
  const parts = value.length <= CHUNK ? [value] : value.match(new RegExp(`.{1,${CHUNK}}`, "g"))!;
  await page.context().addCookies(
    parts.map((v, i) => ({
      name: parts.length === 1 ? COOKIE : `${COOKIE}.${i}`,
      value: v,
      domain: "localhost",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax" as const,
    })),
  );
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
