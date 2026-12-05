// T3.4: visits list and detail data (lib/visits.ts) against the fake Supabase.
import { createClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { TEST_KEYS, VECTOR_PHONE, VECTOR_TOKEN } from "./crypto-vectors";
import { PING_FAR_M, ROW_LIMIT, SHOP_FAR_M, isVisitId, loadVisit, loadVisits, parseFilters, pingCheck, shopCheck } from "@/lib/visits";

vi.mock("server-only", () => ({}));

const b64 = (n: number) => Buffer.alloc(32, n).toString("base64");
const ENV = {
  SUPABASE_URL: "http://127.0.0.1:54329",
  SUPABASE_ANON_KEY: "k",
  SUPABASE_SERVICE_ROLE_KEY: "s",
  CSRF_SECRET: b64(3),
  FIELD_ASSIST_DATA_KEY: TEST_KEYS.data.toString("base64"),
  FIELD_ASSIST_HASH_KEY: b64(2),
};
beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
});

const NOW = new Date("2026-12-03T10:00:00Z");
const TODAY = "2026-12-03";
const OFFICER = "00000000-0000-4000-8000-000000000a02";
const V1 = "00000000-0000-4000-8000-0000000000b1";
const V2 = "00000000-0000-4000-8000-0000000000b2";
const PHOTO = "visit-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000001-0000-4000-8000-000000000000.jpg";
const AUDIO = "visit-audio/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000002-0000-4000-8000-000000000000.webm";

const visit = (id: string, extra: Record<string, unknown> = {}) => ({
  id, officer_id: OFFICER, officer_name: "Karthik Subramanian", work_date: TODAY, created_at: "2026-12-03T04:00:00Z",
  shop_name: "Sri Murugan Stores, T. Nagar", shopkeeper_name: "Murugan", area: "T. Nagar", phone_enc: VECTOR_TOKEN,
  outcome: "order", order_value: 900, order_notes: "<b>2 cartons</b>", not_converted_reason: null, audio_path: null, lat: 13.04, lng: 80.23, ...extra,
});
const photo = (visit_id: string, kind: string, extra: Record<string, unknown> = {}) => ({
  visit_id, kind, path: PHOTO, lat: 13.04, lng: 80.23, accuracy_m: 12, taken_at: "2026-12-03T03:59:30Z", distance_from_shop_m: 20, ping_distance_m: 30, ...extra,
});

async function setup(visits: Record<string, unknown>[], photos: Record<string, unknown>[]) {
  const fake = createFake({ anonKey: "k" });
  fake.state.tables.visits_v = visits;
  fake.state.tables.photos = photos;
  fake.state.storage[PHOTO] = { contentType: "image/jpeg", size: 1, data: "AA==" };
  fake.state.storage[AUDIO] = { contentType: "audio/webm", size: 1, data: "AA==" };
  const db = createClient(ENV.SUPABASE_URL, "k", { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  const u = fake.addUser({ email: "asha@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  return { fake, db };
}

describe("parseFilters", () => {
  it("defaults to today, no officer, any outcome", () => {
    expect(parseFilters({}, NOW)).toEqual({ date: TODAY, officer: "", outcome: "" });
  });
  it("falls back on junk, future dates, non-UUID officers and unknown outcomes", () => {
    expect(parseFilters({ date: "2026-12-04", officer: "../../x", outcome: "won" }, NOW)).toEqual({ date: TODAY, officer: "", outcome: "" });
    expect(parseFilters({ date: "2026-02-30" }, NOW).date).toBe(TODAY);
  });
  it("keeps valid values, lowercasing the UUID and using the first of repeated params", () => {
    expect(parseFilters({ date: ["2026-11-20", "x"], officer: OFFICER.toUpperCase(), outcome: "not_converted" }, NOW)).toEqual({
      date: "2026-11-20", officer: OFFICER, outcome: "not_converted",
    });
  });
  it("uses the IST day for today", () => {
    expect(parseFilters({ date: "2026-12-04" }, new Date("2026-12-03T19:00:00Z")).date).toBe("2026-12-04");
  });
});

describe("checks", () => {
  it("distance from shop: exactly 150 m passes, 151 m fails", () => {
    expect(shopCheck(SHOP_FAR_M)?.ok).toBe(true);
    expect(shopCheck(150.4)?.ok).toBe(false);
    expect(shopCheck(null)).toBeNull();
  });
  it("tracked location wording", () => {
    expect(pingCheck(40)).toEqual({ ok: true, text: "matches tracked location (40 m)" });
    expect(pingCheck(PING_FAR_M)).toMatchObject({ ok: true });
    expect(pingCheck(2400)).toEqual({ ok: false, text: "2.4 km from tracked location" });
    expect(pingCheck(null)).toEqual({ ok: false, text: "no tracked location within ±10 min" });
  });
});

describe("loadVisits", () => {
  const f = { date: TODAY, officer: "", outcome: "" as const };
  it("masks the phone to the last 4 digits and flags failed location checks", async () => {
    const { db } = await setup(
      [visit(V1), visit(V2, { phone_enc: "garbage", created_at: "2026-12-03T05:00:00Z" })],
      [photo(V1, "shop_front"), photo(V2, "shop_front", { distance_from_shop_m: 151 })],
    );
    const { rows, truncated } = await loadVisits(db, f);
    expect(truncated).toBe(false);
    expect(rows.map((r) => [r.id, r.failed, r.phone, r.time])).toEqual([
      [V1, false, `+91 •••••• ${VECTOR_PHONE.slice(-4)}`, "09:30"],
      [V2, true, "—", "10:30"],
    ]);
    expect(rows[0]!.phone).not.toContain(VECTOR_PHONE.slice(0, 6));
  });
  it("exactly 150 m from the shop with a close ping is not flagged; a missing ping is", async () => {
    const { db } = await setup([visit(V1), visit(V2)], [photo(V1, "shop_front", { distance_from_shop_m: 150 }), photo(V2, "shop_front", { ping_distance_m: null })]);
    const { rows } = await loadVisits(db, f);
    expect(rows.map((r) => r.failed)).toEqual([false, true]);
  });
  it("filters by date, officer and outcome", async () => {
    const { db } = await setup([visit(V1), visit(V2, { outcome: "not_converted", order_value: null, officer_id: "00000000-0000-4000-8000-000000000a03" })], []);
    expect((await loadVisits(db, { ...f, date: "2026-12-02" })).rows).toEqual([]);
    expect((await loadVisits(db, { ...f, officer: OFFICER })).rows.map((r) => r.id)).toEqual([V1]);
    expect((await loadVisits(db, { ...f, outcome: "not_converted" })).rows.map((r) => r.id)).toEqual([V2]);
  });
  it("caps at 500 rows and says so", async () => {
    const many = Array.from({ length: ROW_LIMIT + 1 }, (_, i) => visit(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`));
    const { db } = await setup(many, []);
    const r = await loadVisits(db, f);
    expect(r.rows).toHaveLength(ROW_LIMIT);
    expect(r.truncated).toBe(true);
  });
});

describe("loadVisit", () => {
  it("returns null for a non-UUID, path-like or unknown id", async () => {
    const { db } = await setup([visit(V1)], []);
    for (const id of ["../../x", "x", "", "00000000-0000-4000-8000-0000000000ff"]) expect(await loadVisit(db, id)).toBeNull();
    expect(isVisitId(V1)).toBe(true);
  });
  it("does not sign a path outside the allowlist", async () => {
    const { db } = await setup([visit(V1)], [photo(V1, "shop_front", { path: "checkin-selfies/x/y.jpg" })]);
    expect((await loadVisit(db, V1))!.photos[0]).toMatchObject({ url: null });
  });
  it("signs photo and audio URLs for 600 s, shows the full phone and labels the missing slot", async () => {
    const { fake, db } = await setup([visit(V1, { audio_path: AUDIO })], [photo(V1, "shop_front"), photo(V1, "shop_selfie", { path: PHOTO, distance_from_shop_m: 150, ping_distance_m: 2400 })]);
    const v = await loadVisit(db, V1);
    expect(v?.phone).toBe(VECTOR_PHONE);
    expect(v?.notes).toBe("<b>2 cartons</b>"); // raw text; React escapes it
    expect(v?.audioUrl).toContain("/storage/v1/object/sign/visit-audio/");
    expect(v?.photos.map((p) => [p.kind, p.missing])).toEqual([["shop_front", false], ["shop_banner", true], ["shop_selfie", false]]);
    const selfie = v!.photos[2]!;
    if (selfie.missing) throw new Error("unreachable");
    expect(selfie.url).toContain("/storage/v1/object/sign/visit-photos/");
    expect(selfie.shopCheck).toEqual({ ok: true, text: "150 m from shop" });
    expect(selfie.pingCheck.text).toBe("2.4 km from tracked location");
    const signs = fake.calls.filter((c) => c.path.includes("/object/sign/"));
    expect(signs.length).toBeGreaterThan(0);
    for (const c of signs) expect((c.body as { expiresIn: number }).expiresIn).toBe(600);
  });
  it("shows 'unavailable' when decryption fails and no voice note when there is none", async () => {
    const { db } = await setup([visit(V1, { phone_enc: "v1.bad.bad" })], []);
    const v = await loadVisit(db, V1);
    expect(v?.phone).toBe("unavailable");
    expect(v?.audioUrl).toBeNull();
  });
});
