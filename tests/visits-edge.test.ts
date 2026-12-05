// T3.4 edge cases: filter fallbacks at the IST day boundary, detail ids, signed URLs, missing objects,
// threshold wording, phone decrypt/tamper/escaping and the 500-row volume, against the fake Supabase.
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { TEST_KEYS, VECTOR_PHONE, VECTOR_TOKEN } from "./crypto-vectors";
import { encryptPhone } from "@/lib/crypto";
import { PING_FAR_M, ROW_LIMIT, SHOP_FAR_M, loadVisit, loadVisits, parseFilters, photoFails, pingCheck, shopCheck } from "@/lib/visits";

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
afterEach(() => vi.restoreAllMocks());

const NOW = new Date("2026-12-03T10:00:00Z");
const TODAY = "2026-12-03";
const OFFICER = "00000000-0000-4000-8000-000000000a02";
const ADMIN_ID = "00000000-0000-4000-8000-000000000a01";
const V1 = "00000000-0000-4000-8000-0000000000c1";
const V2 = "00000000-0000-4000-8000-0000000000c2";
const PHOTO = "visit-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000003-0000-4000-8000-000000000000.jpg";
const PHOTO2 = "visit-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000004-0000-4000-8000-000000000000.jpg";
const AUDIO = "visit-audio/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000003-0000-4000-8000-000000000000.webm";
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const visit = (id: string, extra: Record<string, unknown> = {}) => ({
  id, officer_id: OFFICER, officer_name: "Kavya Ramaswamy", work_date: TODAY, created_at: "2026-12-03T04:00:00Z",
  shop_name: "Sri Venkateswara Tea Stall, Mylapore", shopkeeper_name: "Venkatesh Iyer", area: "Mylapore", phone_enc: VECTOR_TOKEN,
  outcome: "order", order_value: 640, order_notes: null, not_converted_reason: null, audio_path: null, lat: 13.0338, lng: 80.2697, ...extra,
});
const photo = (visit_id: string, kind: string, extra: Record<string, unknown> = {}) => ({
  visit_id, kind, path: PHOTO, lat: 13.0338, lng: 80.2697, accuracy_m: 9, taken_at: "2026-12-03T03:59:30Z", distance_from_shop_m: 20, ping_distance_m: 30,
  exif: { GPSLatitude: 13.0338, Make: "Redmi" }, ...extra,
});

async function setup(visits: Record<string, unknown>[], photos: Record<string, unknown>[], storage: string[] = [PHOTO, PHOTO2, AUDIO]) {
  const fake = createFake({ anonKey: "k" });
  fake.state.tables.visits_v = visits;
  fake.state.tables.photos = photos;
  for (const s of storage) fake.state.storage[s] = { contentType: s.endsWith(".webm") ? "audio/webm" : "image/jpeg", size: 1, data: "AA==" };
  const db = createClient(ENV.SUPABASE_URL, "k", { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false } });
  const u = fake.addUser({ email: "deepa@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  return { fake, db };
}
const ALL = { date: TODAY, officer: "", outcome: "" as const };

describe("AC1 parseFilters edge cases", () => {
  const DEF = { date: TODAY, officer: "", outcome: "" };
  it.each([
    ["tomorrow", "2026-12-04"],
    ["far future", "2999-01-01"],
    ["Feb 30", "2026-02-30"],
    ["month 13", "2026-13-01"],
    ["day 00", "2026-12-00"],
    ["non-leap Feb 29", "2026-02-29"],
    ["no zero pad", "2026-1-5"],
    ["with time", "2026-12-01T00:00:00Z"],
    ["slash form", "2026/12/01"],
    ["empty", ""],
    ["whitespace", " 2026-12-01"],
    ["script", "<script>"],
  ])("date %s falls back to today", (_, date) => {
    expect(parseFilters({ date }, NOW)).toEqual(DEF);
  });
  it("accepts a leap day, today and yesterday", () => {
    expect(parseFilters({ date: "2024-02-29" }, NOW).date).toBe("2024-02-29");
    expect(parseFilters({ date: TODAY }, NOW).date).toBe(TODAY);
    expect(parseFilters({ date: "2026-12-02" }, NOW).date).toBe("2026-12-02");
  });
  it("IST boundary: at 23:59:59 IST tomorrow is still future; at 00:00:00 IST it is today", () => {
    expect(parseFilters({ date: "2026-12-04" }, new Date("2026-12-03T18:29:59.999Z")).date).toBe(TODAY);
    expect(parseFilters({}, new Date("2026-12-03T18:29:59.999Z")).date).toBe(TODAY);
    expect(parseFilters({ date: "2026-12-04" }, new Date("2026-12-03T18:30:00Z")).date).toBe("2026-12-04");
    expect(parseFilters({}, new Date("2026-12-03T18:30:00Z")).date).toBe("2026-12-04");
    // UTC date is still 12-03 just after IST midnight; the default must not lag a day behind.
    expect(parseFilters({}, new Date("2026-12-03T18:31:00Z")).date).not.toBe(TODAY);
  });
  it("arrays: an empty array or a first junk element falls back", () => {
    expect(parseFilters({ date: [] as string[], officer: [] as string[], outcome: [] as string[] }, NOW)).toEqual(DEF);
    expect(parseFilters({ date: ["2999-01-01", "2026-12-01"] }, NOW).date).toBe(TODAY);
    expect(parseFilters({ outcome: ["won", "order"] }, NOW).outcome).toBe("");
    expect(parseFilters({ officer: ["x", OFFICER] }, NOW).officer).toBe("");
  });
  it.each([
    ["non-UUID", "abc"],
    ["UUID with braces", `{${OFFICER}}`],
    ["UUID too long", `${OFFICER}0`],
    ["UUID without dashes", OFFICER.replace(/-/g, "")],
    ["SQL", "' or 1=1 --"],
    ["PostgREST operator smuggling", `eq.${OFFICER}`],
    ["list smuggling", `${OFFICER},${ADMIN_ID}`],
    ["empty", ""],
  ])("officer %s falls back to all officers", (_, officer) => {
    expect(parseFilters({ officer }, NOW).officer).toBe("");
  });
  it("an uppercase officer UUID is lowercased; an admin or inactive id is a well-formed UUID and passes validation", () => {
    expect(parseFilters({ officer: OFFICER.toUpperCase() }, NOW).officer).toBe(OFFICER);
    expect(parseFilters({ officer: ADMIN_ID }, NOW).officer).toBe(ADMIN_ID);
  });
  it.each([["won"], ["ORDER"], ["Order"], ["order "], ["not-converted"], [""], ["null"]])("outcome %j falls back to any", (outcome) => {
    expect(parseFilters({ outcome }, NOW).outcome).toBe("");
  });
  it("non-string junk never throws", () => {
    expect(() => parseFilters({ date: undefined, officer: undefined, outcome: undefined }, NOW)).not.toThrow();
  });
});

describe("AC1 filters reach the query only as validated values", () => {
  it("an admin id or an unknown officer yields an empty list, not an error", async () => {
    const { db } = await setup([visit(V1)], []);
    expect((await loadVisits(db, { ...ALL, officer: ADMIN_ID })).rows).toEqual([]);
  });
  it("an inactive officer's visits are still listed when filtered by id", async () => {
    const { db } = await setup([visit(V1, { officer_id: "00000000-0000-4000-8000-000000000a09", officer_name: "Ravi Chandran" })], []);
    const { rows } = await loadVisits(db, { ...ALL, officer: "00000000-0000-4000-8000-000000000a09" });
    expect(rows.map((r) => r.officer)).toEqual(["Ravi Chandran"]);
  });
  it("orders by created_at ascending and asks for ROW_LIMIT + 1", async () => {
    const { fake, db } = await setup([visit(V2, { created_at: "2026-12-03T06:00:00Z" }), visit(V1, { created_at: "2026-12-03T03:00:00Z" })], []);
    const { rows } = await loadVisits(db, ALL);
    expect(rows.map((r) => r.id)).toEqual([V1, V2]);
    const q = fake.calls.find((c) => c.path.endsWith("/rest/v1/visits_v"))!;
    expect(q.search).toContain(`limit=${ROW_LIMIT + 1}`);
    expect(q.search).toContain("order=created_at.asc");
  });
});

describe("AC2 volume", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => visit(uuid(0x1000 + i), { created_at: new Date(Date.parse("2026-12-03T00:00:00Z") + i * 60_000).toISOString() }));
  it("exactly 500 visits: all shown, not truncated", async () => {
    const { db } = await setup(many(ROW_LIMIT), []);
    const r = await loadVisits(db, ALL);
    expect(r.rows).toHaveLength(ROW_LIMIT);
    expect(r.truncated).toBe(false);
  });
  it("499 visits: not truncated", async () => {
    const { db } = await setup(many(ROW_LIMIT - 1), []);
    expect((await loadVisits(db, ALL)).truncated).toBe(false);
  });
  it("a 500-visit day: failed badges are found across every photo chunk (first, chunk edges, last)", async () => {
    const vs = many(ROW_LIMIT);
    const bad = [0, 99, 100, 250, 399, 400, 499];
    const photos = vs.map((v, i) => photo(v.id, "shop_front", bad.includes(i) ? { ping_distance_m: 900 } : {}));
    const { fake, db } = await setup(vs, photos);
    const r = await loadVisits(db, ALL);
    expect(r.rows.flatMap((row, i) => (row.failed ? [i] : []))).toEqual(bad);
    expect(fake.calls.filter((c) => c.path.endsWith("/rest/v1/photos")).length).toBe(5);
  });
  it("the 501st visit is cut, including its photos", async () => {
    const vs = many(ROW_LIMIT + 1);
    const { db } = await setup(vs, [photo(vs[ROW_LIMIT]!.id, "shop_front", { ping_distance_m: null })]);
    const r = await loadVisits(db, ALL);
    expect(r.truncated).toBe(true);
    expect(r.rows.some((x) => x.id === vs[ROW_LIMIT]!.id)).toBe(false);
    expect(r.rows.some((x) => x.failed)).toBe(false);
  });
});

describe("AC2/AC3 location checks at the thresholds", () => {
  it.each([
    [{ distance_from_shop_m: null, ping_distance_m: 30 }, false],
    [{ distance_from_shop_m: SHOP_FAR_M, ping_distance_m: PING_FAR_M }, false],
    [{ distance_from_shop_m: SHOP_FAR_M + 0.001, ping_distance_m: 30 }, true],
    [{ distance_from_shop_m: 20, ping_distance_m: PING_FAR_M + 0.001 }, true],
    [{ distance_from_shop_m: 20, ping_distance_m: null }, true],
    [{ distance_from_shop_m: 0, ping_distance_m: 0 }, false],
  ])("photoFails(%j) = %s", (p, want) => {
    expect(photoFails(p)).toBe(want);
  });
  it("ping exactly at 500 m matches; just above warns in km; null warns about the ±10 min window", () => {
    expect(pingCheck(PING_FAR_M)).toEqual({ ok: true, text: "matches tracked location (500 m)" });
    expect(pingCheck(501)).toEqual({ ok: false, text: "0.5 km from tracked location" });
    expect(pingCheck(0)).toEqual({ ok: true, text: "matches tracked location (0 m)" });
    expect(pingCheck(null).ok).toBe(false);
  });
  it("badge and drawer warning agree for every ping distance around the threshold", () => {
    for (const d of [null, 0, 499.9, 500, 500.1, 501, 2400]) {
      expect(photoFails({ distance_from_shop_m: 10, ping_distance_m: d })).toBe(!pingCheck(d).ok);
    }
    for (const d of [0, 149.9, 150, 150.1, 900]) {
      expect(photoFails({ distance_from_shop_m: d, ping_distance_m: 10 })).toBe(shopCheck(d)?.ok === false);
    }
  });
});

describe("AC3/AC4 detail: ids, photos, signed URLs, voice note", () => {
  it("returns null for path-like, photo-path, padded or malformed ids without querying another visit", async () => {
    const { fake, db } = await setup([visit(V1)], [photo(V1, "shop_front")]);
    for (const id of ["../../x", PHOTO, `${V1}/../${V2}`, ` ${V1}`, `${V1} `, `${V1}%00`, V1.slice(0, -1), `${V1}0`, "null", "%2e%2e%2fx"]) {
      expect(await loadVisit(db, id)).toBeNull();
    }
    expect(fake.calls.filter((c) => c.path.includes("/rest/v1/")).length).toBe(0); // rejected before any query
  });
  it("an uppercase UUID finds the visit (lowercased)", async () => {
    const { db } = await setup([visit(V1)], []);
    expect((await loadVisit(db, V1.toUpperCase()))?.id).toBe(V1);
  });
  it("an unknown UUID is null", async () => {
    const { db } = await setup([visit(V1)], [photo(V1, "shop_front")]);
    expect(await loadVisit(db, V2)).toBeNull();
  });
  it("only the requested visit's photos are used, even when another visit shares the day", async () => {
    const { db } = await setup([visit(V1), visit(V2)], [photo(V2, "shop_front", { path: PHOTO2 }), photo(V1, "shop_banner")]);
    const v = await loadVisit(db, V1);
    expect(v!.photos.map((p) => p.missing)).toEqual([true, false, true]);
    const banner = v!.photos[1]!;
    if (banner.missing) throw new Error("unreachable");
    expect(banner.url).toContain("00000003-0000-4000-8000-000000000000.jpg");
    expect(banner.url).not.toContain("00000004-0000-4000-8000-000000000000.jpg");
  });
  it("signed URLs use the sign endpoint for 600 s, never the public object URL", async () => {
    const { fake, db } = await setup([visit(V1, { audio_path: AUDIO })], [photo(V1, "shop_front"), photo(V1, "shop_banner", { path: PHOTO2 }), photo(V1, "shop_selfie")]);
    const v = await loadVisit(db, V1);
    const urls = [...v!.photos.map((p) => (p.missing ? null : p.url)), v!.audioUrl];
    for (const u of urls) {
      expect(u).toMatch(/\/storage\/v1\/object\/sign\/visit-(photos|audio)\//);
      expect(u).toMatch(/[?&]token=/);
      expect(u).not.toContain("/object/public/");
    }
    expect(fake.calls.some((c) => c.path.includes("/object/public/"))).toBe(false);
    for (const c of fake.calls.filter((x) => x.path.includes("/object/sign/"))) expect((c.body as { expiresIn: number }).expiresIn).toBe(600);
  });
  it("a missing storage object shows 'Photo unavailable' (url null) but keeps meta and checks", async () => {
    const { db } = await setup([visit(V1)], [photo(V1, "shop_front", { path: "visit-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000005-0000-4000-8000-000000000000.jpg" })]);
    const front = (await loadVisit(db, V1))!.photos[0]!;
    if (front.missing) throw new Error("unreachable");
    expect(front.url).toBeNull();
    expect(front.pingCheck.ok).toBe(true);
  });
  it("odd photo paths (no bucket, leading slash, traversal) never produce a URL", async () => {
    const { db } = await setup(
      [visit(V1)],
      [
        photo(V1, "shop_front", { path: "nobucket.jpg" }),
        photo(V1, "shop_banner", { path: "/visit-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000003-0000-4000-8000-000000000000.jpg" }),
        photo(V1, "shop_selfie", { path: "visit-photos/../visit-audio/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000003-0000-4000-8000-000000000000.webm" }),
      ],
    );
    const v = await loadVisit(db, V1);
    expect(v!.photos.map((p) => (p.missing ? "missing" : p.url))).toEqual([null, null, null]);
  });
  it("voice note: a missing object or no audio_path yields no audio URL", async () => {
    const { db } = await setup([visit(V1, { audio_path: "visit-audio/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/2026-12-03/00000005-0000-4000-8000-000000000000.webm" }), visit(V2)], []);
    expect((await loadVisit(db, V1))!.audioUrl).toBeNull();
    expect((await loadVisit(db, V2))!.audioUrl).toBeNull();
  });
  it("a sign-endpoint failure degrades to no URLs instead of throwing", async () => {
    const { fake, db } = await setup([visit(V1, { audio_path: AUDIO })], [photo(V1, "shop_front")]);
    fake.failNext("/storage/v1/object/sign/", { status: 500 });
    fake.failNext("/storage/v1/object/sign/", { status: 500 });
    const v = await loadVisit(db, V1);
    expect(v!.audioUrl).toBeNull();
  });
  it("EXIF and raw storage paths are not part of the detail payload", async () => {
    const { fake, db } = await setup([visit(V1)], [photo(V1, "shop_front")]);
    const v = await loadVisit(db, V1);
    const q = fake.calls.find((c) => c.path.endsWith("/rest/v1/photos"))!;
    expect(decodeURIComponent(q.search)).not.toMatch(/exif|\*/i);
    const front = v!.photos[0]!;
    expect(Object.keys(front).sort()).toEqual(["accuracy", "kind", "lat", "lng", "missing", "pingCheck", "shopCheck", "takenAt", "url"]);
    const json = JSON.stringify(v);
    expect(json).not.toMatch(/exif|GPSLatitude|Redmi/i);
    expect(json).not.toContain(VECTOR_TOKEN); // ciphertext never leaves the server
  });
  it("signed URLs are never logged", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const { db } = await setup([visit(V1, { audio_path: AUDIO })], [photo(V1, "shop_front"), photo(V1, "shop_banner", { path: "visit-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/gone.jpg" })]);
    await loadVisit(db, V1);
    const out = spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n");
    expect(out).not.toMatch(/token=|object\/sign/);
  });
});

describe("AC3 phone: decrypt, tamper, escaping", () => {
  const tamper = (tok: string, part: 1 | 2) => {
    const p = tok.split(".");
    const b = Buffer.from(p[part]!, "base64url");
    b[0] = b[0]! ^ 1;
    p[part] = b.toString("base64url");
    return p.join(".");
  };
  it.each([
    ["tampered ciphertext", tamper(VECTOR_TOKEN, 2)],
    ["tampered iv", tamper(VECTOR_TOKEN, 1)],
    ["truncated tag", VECTOR_TOKEN.slice(0, -4)],
    ["wrong version", VECTOR_TOKEN.replace(/^v1/, "v2")],
    ["other key", encryptPhone(VECTOR_PHONE, Buffer.alloc(32, 0x33))],
    ["empty string", ""],
    ["plaintext phone", VECTOR_PHONE],
  ])("%s: list shows the dash mask, drawer shows 'unavailable'", async (_, phone_enc) => {
    const { db } = await setup([visit(V1, { phone_enc })], []);
    expect((await loadVisits(db, ALL)).rows[0]!.phone).toBe("—");
    expect((await loadVisit(db, V1))!.phone).toBe("unavailable");
  });
  it("null phone_enc: list dash, drawer 'unavailable'", async () => {
    const { db } = await setup([visit(V1, { phone_enc: null })], []);
    expect((await loadVisits(db, ALL)).rows[0]!.phone).toBe("—");
    expect((await loadVisit(db, V1))!.phone).toBe("unavailable");
  });
  it("a freshly encrypted phone: list never carries more than the last 4 digits; drawer has all 10", async () => {
    const phone = "7012398765";
    const { db } = await setup([visit(V1, { phone_enc: encryptPhone(phone, TEST_KEYS.data) })], []);
    const row = (await loadVisits(db, ALL)).rows[0]!;
    expect(row.phone).toBe("+91 •••••• 8765");
    expect(JSON.stringify(row)).not.toContain(phone.slice(0, 6));
    expect((await loadVisit(db, V1))!.phone).toBe(phone);
  });
  it("HTML in shop, shopkeeper, area and notes is returned as plain text (React escapes it)", async () => {
    const x = "<img src=x onerror=alert(1)>";
    const { db } = await setup([visit(V1, { shop_name: `${x} Stores`, shopkeeper_name: `<script>alert(1)</script>`, area: x, order_notes: `"><svg onload=alert(1)>` })], []);
    const v = (await loadVisit(db, V1))!;
    expect([v.shop, v.shopkeeper, v.area, v.notes]).toEqual([`${x} Stores`, "<script>alert(1)</script>", x, `"><svg onload=alert(1)>`]);
    const row = (await loadVisits(db, ALL)).rows[0]!;
    expect(row.shop).toBe(`${x} Stores`);
  });
});
