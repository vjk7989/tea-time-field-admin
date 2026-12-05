// T3.1b: employee list data (lib/employees.ts) against the fake Supabase.
import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { SIGN_TIMEOUT_MS, jointOf, loadEmployees, seenOf } from "@/lib/employees";

vi.mock("server-only", () => ({}));

const URL_ = "http://127.0.0.1:54329";
const NOW = new Date("2026-12-03T10:00:00Z");
const SELFIE = "checkin-selfies/00000000-0000-4000-8000-0000000000a1/2026-12-03/00000000-0000-4000-8000-0000000000b1.jpg";

const row = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, username: `off.${n}`, full_name: `Officer ${String(n).padStart(3, "0")}`, hq: "Madurai", active: true,
  attendance_id: null, beat: null, distributor_name: null, joint_working: null, joint_role: null, joint_name: null, checked_in_at: null,
  work_started_at: null, work_ended_at: null, selfie_path: null, visits_today: 0, orders_today: 0, last_lat: null, last_lng: null, last_seen: null,
  status: "not_checked_in", location_off_since: null, ...extra,
});

async function setup(rows: Record<string, unknown>[], hangSign = false) {
  const fake = createFake({ anonKey: "k" });
  fake.state.tables.employee_today_v = rows;
  fake.state.storage[SELFIE] = { contentType: "image/jpeg", size: 1, data: "AA==" };
  const f: typeof fetch = (i, init) => (hangSign && String(i instanceof Request ? i.url : i).includes("/object/sign/") ? new Promise<Response>(() => {}) : fake.fetch(i, init));
  const db = createClient(URL_, "k", { global: { fetch: f }, auth: { persistSession: false, autoRefreshToken: false } });
  const u = fake.addUser({ email: "asha@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  fake.calls.length = 0;
  return { fake, db };
}

afterEach(() => vi.useRealTimers());

describe("pure helpers", () => {
  it("joint working: No, or role · name", () => {
    expect(jointOf({ joint_working: false, joint_role: null, joint_name: null })).toBe("No");
    expect(jointOf({ joint_working: true, joint_role: "TSM", joint_name: "Ramesh Iyer" })).toBe("TSM · Ramesh Iyer");
  });
  it("last seen: never today, n min ago, location off since (IST)", () => {
    expect(seenOf({ last_seen: null, location_off_since: null }, NOW).text).toBe("never today");
    expect(seenOf({ last_seen: "2026-12-03T09:57:30Z", location_off_since: null }, NOW)).toEqual({ kind: "ago", text: "2 min ago" });
    expect(seenOf({ last_seen: "2026-12-03T09:00:00Z", location_off_since: "2026-12-03T09:00:00Z" }, NOW)).toEqual({ kind: "off", text: "Location off since 14:30" });
  });
});

describe("loadEmployees", () => {
  it("0 officers gives no rows and signs nothing", async () => {
    const { db, fake } = await setup([]);
    expect(await loadEmployees(db, "2026-12-03", NOW)).toEqual([]);
    expect(fake.calls.filter((c) => c.path.includes("/object/sign/"))).toHaveLength(0);
  });

  it("maps a checked-in officer with a signed selfie, status, counts and the route link", async () => {
    const { db } = await setup([
      row(1, { beat: "Anna Nagar – KK Nagar", distributor_name: "Sri Meenakshi Distributors", checked_in_at: "2026-12-03T03:45:00Z", work_started_at: "2026-12-03T03:50:00Z", status: "working", visits_today: 3, orders_today: 2, selfie_path: SELFIE, last_seen: "2026-12-03T09:58:00Z" }),
    ]);
    const r = (await loadEmployees(db, "2026-12-03", NOW))[0]!;
    expect(r).toMatchObject({ officer: "Officer 001", beat: "Anna Nagar – KK Nagar", status: "working", visits: 3, orders: 2, joint: "No" });
    expect(r.checkin.time).toBe("09:15");
    expect(r.checkin.selfieUrl).toMatch(/\/storage\/v1\/object\/sign\//);
    expect(r.seen).toEqual({ kind: "ago", text: "2 min ago" });
    expect(r.route).toBe("/routes?officer=00000000-0000-4000-8000-000000000001&date=2026-12-03");
  });

  it("mismatch comes from location_mismatch; a missing column reads as false", async () => {
    const { db } = await setup([row(1, { location_mismatch: true }), row(2)]);
    const out = await loadEmployees(db, "2026-12-03", NOW);
    expect(out.map((r) => r.mismatch)).toEqual([true, false]);
  });

  it("200 officers: a single sign call that holds only the DB paths", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => row(i + 1, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z", status: "checked_in" }));
    const { db, fake } = await setup(rows);
    const out = await loadEmployees(db, "2026-12-03", NOW);
    expect(out).toHaveLength(200);
    const signs = fake.calls.filter((c) => c.path.includes("/object/sign/"));
    expect(signs).toHaveLength(1);
    expect(out.every((r) => r.checkin.selfieUrl)).toBe(true);
  });

  it("ignores selfie paths outside the check-in bucket", async () => {
    const { db, fake } = await setup([row(1, { selfie_path: "visit-photos/x.jpg", checked_in_at: "2026-12-03T03:45:00Z" })]);
    const r = (await loadEmployees(db, "2026-12-03", NOW))[0]!;
    expect(r.checkin.selfieUrl).toBeNull();
    expect(fake.calls.filter((c) => c.path.includes("/object/sign/"))).toHaveLength(0);
  });

  it("location_off_since equal to work_started_at shows that time", async () => {
    const t = "2026-12-03T03:50:00Z";
    const { db } = await setup([row(1, { status: "working", work_started_at: t, location_off_since: t })]);
    expect((await loadEmployees(db, "2026-12-03", NOW))[0]!.seen).toEqual({ kind: "off", text: "Location off since 09:20" });
  });

  it("a signing timeout omits the thumbnail but keeps the row", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db } = await setup([row(1, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z" })], true);
    const p = loadEmployees(db, "2026-12-03", NOW);
    await vi.advanceTimersByTimeAsync(SIGN_TIMEOUT_MS + 1);
    const r = (await p)[0]!;
    expect(r.checkin.selfieUrl).toBeNull();
    expect(r.checkin.time).toBe("09:15");
  });

  it("a malicious name stays plain text in the data", async () => {
    const { db } = await setup([row(1, { full_name: '<img src=x onerror="alert(1)">' })]);
    expect((await loadEmployees(db, "2026-12-03", NOW))[0]!.officer).toBe('<img src=x onerror="alert(1)">');
  });

  it("a query error throws bad_response", async () => {
    const { db } = await setup([row(1, { visits_today: "x" })]);
    await expect(loadEmployees(db, "2026-12-03", NOW)).rejects.toThrow("bad_response");
  });
});
