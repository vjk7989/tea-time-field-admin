// T3.4 edge cases in the browser: filter fallbacks, escaping, phone exposure, photo/voice edge states,
// direct vs intercepted detail, drawer keyboard behaviour, layout at 375/1280, auth refusal, chunks, CSP, 500-row day.
// Rows are appended through the fake's REST API (service key). Phones are encrypted with E2E_DATA_KEY
// (playwright.config.ts passes the same key to the app as FIELD_ASSIST_DATA_KEY).
import { expect, test, type Page } from "@playwright/test";
import { createCipheriv, randomBytes } from "node:crypto";
import { FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { axeClean, loginAs, noHorizontalScroll } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT ?? "54339"}`;
const OFFICER = "00000000-0000-4000-8000-000000000002"; // field.off in BASE_STATE
const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const GONE_OFFICER = "00000000-0000-4000-8000-0000000e0e0e"; // no active profile: a deactivated officer's history
const PHONE = "9443012786";
const PHONE_TAMPERED = "8072345619";
const XSS_SHOP = `<img src=x onerror="window.__xss=1">Kanaka Durga Stores`;
const XSS_KEEPER = `<script>window.__xss=2</script>Subbu`;
const XSS_NOTES = `"><svg onload="window.__xss=3">2 cartons`;
const DAY_MS = 86_400_000;
const istDay = (offset: number) => new Date(Date.now() + 330 * 60_000 - offset * DAY_MS).toISOString().slice(0, 10);
const svc = { apikey: FAKE_SERVICE_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };

/** v1.<iv>.<ct+tag> AES-256-GCM, the lib/crypto token format, with the shared e2e data key. */
function encrypt(p: string): string {
  const k = process.env.E2E_DATA_KEY;
  if (!k) throw new Error("E2E_DATA_KEY is not set by playwright.config.ts");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(k, "base64"), iv);
  const ct = Buffer.concat([c.update(p, "utf8"), c.final(), c.getAuthTag()]);
  return `v1.${iv.toString("base64url")}.${ct.toString("base64url")}`;
}
function tamper(tok: string): string {
  const p = tok.split(".");
  const b = Buffer.from(p[2]!, "base64url");
  b[0] = b[0]! ^ 1;
  return `${p[0]}.${p[1]}.${b.toString("base64url")}`;
}

async function insert(table: string, rows: unknown[]) {
  const res = await fetch(`${FAKE}/rest/v1/${table}`, {
    method: "POST",
    headers: { ...svc, "content-type": "application/json", prefer: "return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`insert ${table}: ${res.status}`);
}
async function upload(key: string, type: string) {
  const res = await fetch(`${FAKE}/storage/v1/object/${key}`, { method: "POST", headers: { ...svc, "content-type": type }, body: new Uint8Array([1, 2, 3]) });
  if (!res.ok && res.status !== 409) throw new Error(`upload ${key}: ${res.status}`);
}

// Per-project days and id blocks so the two projects never collide with each other or with visits.spec.ts.
const mobile = (p: string) => p === "mobile";
const dayFor = (p: string) => istDay(mobile(p) ? 30 : 31);
const bigDayFor = (p: string) => istDay(mobile(p) ? 40 : 41);
const idFor = (p: string, n: number) => `00000000-0000-4000-8000-${mobile(p) ? "9b" : "9a"}${n.toString(16).padStart(10, "0")}`;
const bigIdFor = (p: string, n: number) => `00000000-0000-4000-8000-${mobile(p) ? "7b" : "7a"}${n.toString(16).padStart(10, "0")}`;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({}, info) => {
  const p = info.project.name;
  const day = dayFor(p);
  const at = (hhmm: string, d = day) => new Date(`${d}T${hhmm}:00+05:30`).toISOString();
  // Signed paths must match visit-photos/<uuid>/<date>/<uuid>.jpg (visit-audio/... .webm); the ids here are per-project and only name objects.
  const folder = `${OFFICER}/${day}`;
  const okPhoto = `visit-photos/${folder}/${idFor(p, 0x51)}.jpg`;
  const missingPhoto = `visit-photos/${folder}/${idFor(p, 0x52)}.jpg`; // valid shape, not in storage
  const goneAudio = `visit-audio/${folder}/${idFor(p, 0x53)}.webm`; // valid shape, not in storage
  const offPatternPhoto = `visit-photos/${folder}/${p}/ok.jpg`; // exists in storage, but is off the allowlist
  await upload(okPhoto, "image/jpeg");
  await upload(offPatternPhoto, "image/jpeg");
  const base = {
    officer_id: OFFICER, officer_name: "Meenakshi Sundaram", work_date: day, area: "Adyar", outcome: "order", order_value: 820,
    order_notes: null, not_converted_reason: null, audio_path: null, lat: 13.0067, lng: 80.2573,
  };
  await insert("visits_v", [
    { ...base, id: idFor(p, 1), created_at: at("09:05"), shop_name: XSS_SHOP, shopkeeper_name: XSS_KEEPER, order_notes: XSS_NOTES, phone_enc: encrypt(PHONE),
      audio_path: goneAudio },
    { ...base, id: idFor(p, 2), created_at: at("09:40"), shop_name: "Thangam Provision Store, Velachery", shopkeeper_name: "Thangaraj", phone_enc: tamper(encrypt(PHONE_TAMPERED)),
      outcome: "not_converted", order_value: null, not_converted_reason: "Owner away" },
    { ...base, id: idFor(p, 3), created_at: at("10:10"), shop_name: "Nithya Agencies, Guindy", shopkeeper_name: "Nithyanandan", phone_enc: encrypt("6380011223"),
      officer_id: GONE_OFFICER, officer_name: "Raghavan Pillai" },
  ]);
  const photo = (visit: string, kind: string, extra: Record<string, unknown> = {}) => ({
    visit_id: visit, officer_id: OFFICER, kind, path: okPhoto, lat: 13.0067, lng: 80.2573, accuracy_m: 7, taken_at: at("09:04"),
    distance_from_shop_m: 40, ping_distance_m: 60, ...extra,
  });
  await insert("photos", [
    photo(idFor(p, 1), "shop_front", { ping_distance_m: 500 }),
    photo(idFor(p, 1), "shop_banner", { path: missingPhoto, ping_distance_m: 501 }),
    photo(idFor(p, 1), "shop_selfie", { ping_distance_m: null }),
    photo(idFor(p, 2), "shop_front"),
    photo(idFor(p, 3), "shop_front", { path: offPatternPhoto }),
  ]);

  const big = bigDayFor(p);
  await insert(
    "visits_v",
    Array.from({ length: 501 }, (_, i) => ({
      ...base, id: bigIdFor(p, i), work_date: big, created_at: new Date(Date.parse(`${big}T08:00:00+05:30`) + i * 60_000).toISOString(),
      shop_name: `Bulk Stores ${String(i).padStart(3, "0")}`, shopkeeper_name: "Ganesan", phone_enc: null,
    })),
  );
});

const listUrl = (p: string, q = "") => `/visits?date=${dayFor(p)}${q}`;
const dialogOf = (page: Page) => page.getByRole("dialog");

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

test.describe("filters fall back to defaults", () => {
  test("future, impossible and repeated dates, junk officers and outcomes", async ({ page }, info) => {
    await loginAs(page);
    const today = istDay(0);
    for (const q of [
      `date=2999-01-01`,
      `date=${istDay(-1)}`,
      `date=2026-02-30`,
      `date=2026-13-01`,
      `date=99999-01-01`,
      `date=2999-01-01&date=${dayFor(info.project.name)}`,
      `date=%3Cscript%3E`,
    ]) {
      await page.goto(`/visits?${q}`);
      await expect(page.getByLabel("Date"), q).toHaveValue(today);
    }
    for (const q of ["officer=not-a-uuid", `officer=${OFFICER}x`, `officer=eq.${OFFICER}`, "officer=%27%20or%201%3D1"]) {
      await page.goto(listUrl(info.project.name, `&${q}`));
      await expect(page.getByLabel("Employee"), q).toHaveValue("");
      await expect(page.locator("tbody tr"), q).toHaveCount(3);
    }
    for (const q of ["outcome=won", "outcome=ORDER", "outcome=won&outcome=order", "outcome="]) {
      await page.goto(listUrl(info.project.name, `&${q}`));
      await expect(page.getByLabel("Outcome"), q).toHaveValue("");
      await expect(page.locator("tbody tr"), q).toHaveCount(3);
    }
  });

  test("uppercase officer UUID selects the officer; admin id is empty; deactivated officer's history still filters", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p, `&officer=${OFFICER.toUpperCase()}`));
    await expect(page.getByLabel("Employee")).toHaveValue(OFFICER);
    await expect(page.locator("tbody tr")).toHaveCount(2);
    await page.goto(listUrl(p, `&officer=${ADMIN_ID}`));
    await expect(page.getByText("No visits match these filters.")).toBeVisible();
    await page.goto(listUrl(p, `&officer=${GONE_OFFICER}`));
    await expect(page.locator("tbody tr")).toHaveCount(1);
    await expect(page.getByText("Raghavan Pillai")).toBeVisible();
  });
});

test.describe("escaping and phone exposure", () => {
  test("HTML in shop, shopkeeper and notes renders as text in the list and the drawer", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p));
    await expect(page.getByRole("link", { name: XSS_SHOP })).toBeVisible();
    await expect(page.getByText(XSS_KEEPER)).toBeVisible();
    await page.getByRole("link", { name: XSS_SHOP }).click();
    const dialog = page.getByRole("dialog", { name: XSS_SHOP });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(XSS_NOTES)).toBeVisible();
    await expect(dialog.getByText(XSS_KEEPER)).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    await expect(page.locator(`img[src="x"], svg[onload]`)).toHaveCount(0);
  });

  test("the full phone is never in the list HTML; only the drawer shows it; tampered ciphertext is 'unavailable'", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    const res = await page.goto(listUrl(p));
    const html = (await res!.text()) + (await page.content());
    expect(html).not.toContain(PHONE);
    expect(html).not.toContain(PHONE.slice(0, 6));
    expect(html).not.toContain(PHONE_TAMPERED);
    await expect(page.getByText(`+91 •••••• ${PHONE.slice(-4)}`)).toBeVisible();
    await expect(page.locator("tbody tr", { hasText: "Thangam Provision Store" }).getByText("—").first()).toBeVisible();

    await page.getByRole("link", { name: XSS_SHOP }).click();
    await expect(dialogOf(page).getByText(PHONE, { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialogOf(page)).toBeHidden();

    await page.getByRole("link", { name: "Thangam Provision Store, Velachery" }).click();
    const d2 = page.getByRole("dialog", { name: "Thangam Provision Store, Velachery" });
    await expect(d2.getByText("unavailable", { exact: true })).toBeVisible();
    expect(await d2.innerText()).not.toContain(PHONE_TAMPERED);
  });
});

test.describe("detail drawer and page", () => {
  test("photo edge states: missing object, ping exactly 500 m, 501 m, none; private signed URLs; missing voice object", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p));
    await page.getByRole("link", { name: XSS_SHOP }).click();
    const d = dialogOf(page);
    await expect(d).toBeVisible();
    await expect(d.getByText("matches tracked location (500 m)")).toBeVisible();
    await expect(d.getByText("0.5 km from tracked location")).toBeVisible();
    await expect(d.getByText("no tracked location within ±10 min")).toBeVisible();
    await expect(d.getByText("Photo unavailable")).toHaveCount(1); // banner object missing
    await expect(d.getByRole("img")).toHaveCount(2);
    for (const src of await d.locator("img").evaluateAll((els) => els.map((e) => e.getAttribute("src") ?? ""))) {
      expect(src).toMatch(/\/storage\/v1\/object\/sign\/visit-photos\/.+[?&]token=/);
      expect(src).not.toContain("/object/public/");
    }
    await expect(d.getByText("Voice note unavailable")).toBeVisible(); // audio_path set, object gone
    await expect(d.locator("audio")).toHaveCount(0);
    // EXIF is never rendered; only the recorded fix and the checks.
    expect(await d.innerText()).not.toMatch(/exif|Make|Model|GPSLatitude/i);
    // The list badge agrees with the drawer warnings.
    await page.keyboard.press("Escape");
    await expect(page.locator("tbody tr", { hasText: "Kanaka Durga Stores" }).getByText("Location check failed")).toBeVisible();
    await expect(page.getByText("Location check failed")).toHaveCount(1);
  });

  test("an off-pattern photo path that exists in storage is shown as unavailable", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(`/visits/${idFor(p, 3)}`);
    await expect(page.getByRole("heading", { name: "Nithya Agencies, Guindy", level: 1 })).toBeVisible();
    await expect(page.getByText("Photo unavailable")).toHaveCount(1);
    expect(await page.locator("img[src*='/storage/v1/object/sign/']").count()).toBe(0);
  });

  test("direct navigation renders the full page; soft navigation renders the drawer; reload turns the drawer into the page", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(`/visits/${idFor(p, 3)}`);
    await expect(page.getByRole("heading", { name: "Nithya Agencies, Guindy", level: 1 })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.goto(listUrl(p));
    await page.getByRole("link", { name: "Nithya Agencies, Guindy" }).click();
    await expect(page.getByRole("dialog", { name: "Nithya Agencies, Guindy" })).toBeVisible();
    await expect(page.locator("h1", { hasText: "Visits" })).toBeAttached(); // list stays underneath (aria-hidden by the modal)
    await expect(page).toHaveURL(new RegExp(`/visits/${idFor(p, 3)}$`));
    await page.reload();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Nithya Agencies, Guindy", level: 1 })).toBeVisible();
  });

  test("unknown UUID, uppercase-of-unknown and another visit's photo path are 404", async ({ page }, info) => {
    await loginAs(page);
    const p = info.project.name;
    for (const id of ["00000000-0000-4000-8000-00000000dead", `${idFor(p, 1)}x`, encodeURIComponent(`visit-photos/${OFFICER}/${dayFor(p)}/${p}/ok.jpg`)]) {
      const res = await page.goto(`/visits/${id}`);
      expect(res?.status(), id).toBe(404);
    }
    const res = await page.goto(`/visits/${idFor(p, 3).toUpperCase()}`);
    expect(res?.status()).toBe(200);
  });

  test("browser back closes the drawer and returns to the list", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p));
    await page.getByRole("link", { name: "Nithya Agencies, Guindy" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/visits\\?date=${dayFor(p)}$`));
    await expect(page.getByRole("link", { name: "Nithya Agencies, Guindy" })).toBeVisible();
  });

  test("focus is trapped inside the drawer", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p));
    await page.getByRole("link", { name: XSS_SHOP }).click();
    const d = dialogOf(page);
    await expect(d).toBeVisible();
    for (const key of ["Tab", "Shift+Tab"]) {
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press(key);
        expect(await d.evaluate((el) => el.contains(document.activeElement)), `${key} #${i}`).toBe(true);
      }
    }
  });
});

test.describe("layout and accessibility", () => {
  test("drawer is full screen at 375 px and a right-hand side sheet at 1280 px; axe on list and drawer", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p));
    await noHorizontalScroll(page);
    await axeClean(page);
    await page.getByRole("link", { name: "Nithya Agencies, Guindy" }).click();
    const d = dialogOf(page);
    await expect(d).toBeVisible();
    await page.waitForTimeout(400); // let the open animation settle before measuring
    const box = (await d.boundingBox())!;
    const vp = page.viewportSize()!;
    if (mobile(p)) {
      expect(vp.width).toBe(375);
      expect(Math.round(box.x)).toBe(0);
      expect(Math.round(box.y)).toBe(0);
      expect(Math.round(box.width)).toBe(375);
      expect(Math.round(box.height)).toBe(vp.height);
    } else {
      expect(vp.width).toBe(1280);
      expect(box.width).toBeLessThanOrEqual(576);
      expect(Math.round(box.x + box.width)).toBe(1280);
      expect(Math.round(box.height)).toBe(vp.height);
      await expect(page.locator("table")).toBeVisible(); // desktop keeps the table layout behind
    }
    await axeClean(page);
  });
});

test.describe("security", () => {
  test("anonymous requests to the list and detail are refused", async ({ page }, info) => {
    for (const path of ["/visits", `/visits/${idFor(info.project.name, 1)}`, listUrl(info.project.name)]) {
      await page.goto(path);
      await expect(page, path).toHaveURL(/\/login/);
      expect(await page.content()).not.toContain("Meenakshi Sundaram");
    }
  });

  test("an officer's session is refused", async ({ page }, info) => {
    for (const path of [listUrl(info.project.name), `/visits/${idFor(info.project.name, 1)}`]) {
      await loginAs(page, "field.off"); // the refusal signs the session out, so sign in again per path
      await page.goto(path);
      await expect(page, path).toHaveURL(/\/login\?e=role/);
      expect(await page.content()).not.toContain(PHONE);
    }
  });

  test("RSC drawer fetch without a session leaks nothing", async ({ request }, info) => {
    const res = await request.get(`/visits/${idFor(info.project.name, 1)}`, { headers: { RSC: "1", "Next-Router-State-Tree": "%5B%22%22%5D" }, maxRedirects: 0 });
    const body = await res.text();
    expect(body).not.toContain(PHONE);
    expect(body).not.toContain("Kanaka Durga");
    expect(body).not.toContain("/object/sign/");
  });

  test("client chunks carry no service key or data key; no CSP violations on the list", async ({ page }, info) => {
    const check = await trackCsp(page);
    await loginAs(page);
    await page.goto(listUrl(info.project.name));
    await expect(page.locator("tbody tr")).toHaveCount(3);
    await check();
    await page.getByRole("link", { name: XSS_SHOP }).click();
    await expect(dialogOf(page)).toBeVisible();
    const srcs = await page.locator("script[src]").evaluateAll((els) => els.map((e) => (e as HTMLScriptElement).src));
    expect(srcs.length).toBeGreaterThan(0);
    const secrets = ["canary-service-key", process.env.E2E_DATA_KEY!].filter(Boolean);
    for (const src of srcs) {
      const js = await (await page.request.get(src)).text();
      for (const s of secrets) expect(js.includes(s), `${s.slice(0, 6)}... in ${src}`).toBe(false);
    }
    const html = await page.content();
    for (const s of secrets) expect(html).not.toContain(s);
  });
});

test.describe("volume", () => {
  test("a 501-visit day shows the first 500 in time order with the note; the next day has none of them", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(`/visits?date=${bigDayFor(p)}`);
    await expect(page.getByRole("status")).toHaveText("Showing first 500 visits");
    await expect(page.locator("tbody tr")).toHaveCount(500);
    await expect(page.locator("tbody tr").first()).toContainText("Bulk Stores 000");
    await expect(page.locator("tbody tr").last()).toContainText("Bulk Stores 499");
    await expect(page.getByText("Bulk Stores 500")).toHaveCount(0);
    await noHorizontalScroll(page);
    await page.goto(`/visits?date=${istDay(mobile(p) ? 39 : 42)}`);
    await expect(page.getByText("Bulk Stores 000")).toHaveCount(0);
  });

  test("a normal day has no truncation note", async ({ page }, info) => {
    await loginAs(page);
    await page.goto(listUrl(info.project.name));
    await expect(page.getByText(/Showing first/)).toHaveCount(0);
  });
});

// Last in the serial chain so a failure here does not skip the other cases.
test.describe("drawer focus return", () => {
  test("Escape closes the drawer and focus returns to the row's link", async ({ page }, info) => {
    const p = info.project.name;
    await loginAs(page);
    await page.goto(listUrl(p));
    const link = page.getByRole("link", { name: "Nithya Agencies, Guindy" });
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(/\/visits\?date=/);
    await expect(link).toBeFocused();
  });

  test("no CSP violations when the drawer opens (soft navigation) or the detail page loads", async ({ page }, info) => {
    const check = await trackCsp(page);
    await loginAs(page);
    await page.goto(`/visits/${idFor(info.project.name, 1)}`);
    await expect(page.locator("img").first()).toBeVisible();
    await check();
    await page.goto(listUrl(info.project.name));
    await page.getByRole("link", { name: XSS_SHOP }).click();
    await expect(dialogOf(page)).toBeVisible();
    await expect(dialogOf(page).locator("img").first()).toBeVisible();
    await check();
  });
});
