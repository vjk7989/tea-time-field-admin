// T3.1b edge cases: joint-working and last-seen wording at their boundaries, IST check-in times across midnight,
// zero/null counts, selfie path filtering (bucket prefix, traversal), signing failure/timeout/batching/expiry,
// route-link encoding, 200 officers, and the rendered table (escaping, no `style`, status labels) against the fake Supabase.
import { createClient } from "@supabase/supabase-js";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";
import { SELFIE_BUCKET, SIGN_S, SIGN_TIMEOUT_MS, jointOf, loadEmployees, seenOf, signSelfies, type EmployeeRow } from "@/lib/employees";

vi.mock("server-only", () => ({}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
// The T1.6 server actions are not under test here; the table only needs their references.
vi.mock("@/app/(admin)/employees/account-actions", () => ({ createOfficer: vi.fn(), resetPassword: vi.fn(), setOfficerActive: vi.fn() }));

const URL_ = "http://127.0.0.1:54329";
const NOW = new Date("2026-12-03T10:00:00Z");
const TODAY = "2026-12-03";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// Only `checkin-selfies/<uuid>/<YYYY-MM-DD>/<uuid>.jpg` is ever signed.
const selfieOf = (officer: string, file: string, day = "2026-12-03") => `checkin-selfies/${officer}/${day}/${file}.jpg`;
const SELFIE = selfieOf(uuid(901), uuid(951));
const SELFIE2 = selfieOf(uuid(902), uuid(952));

const row = (n: number, extra: Record<string, unknown> = {}) => ({
  id: uuid(n), username: `off.${n}`, full_name: `Officer ${String(n).padStart(3, "0")}`, hq: "Madurai", active: true,
  attendance_id: null, beat: null, distributor_name: null, joint_working: null, joint_role: null, joint_name: null, checked_in_at: null,
  work_started_at: null, work_ended_at: null, selfie_path: null, visits_today: 0, orders_today: 0, last_lat: null, last_lng: null, last_seen: null,
  status: "not_checked_in", location_off_since: null, ...extra,
});

type FetchMode = "ok" | "hang" | "throw";
async function setup(rows: Record<string, unknown>[], mode: FetchMode = "ok", storage: string[] = [SELFIE, SELFIE2]) {
  const fake = createFake({ anonKey: "k" });
  fake.state.tables.employee_today_v = rows;
  for (const s of storage) fake.state.storage[s] = { contentType: "image/jpeg", size: 1, data: "AA==" };
  const isSign = (i: RequestInfo | URL) => String(i instanceof Request ? i.url : i).includes("/object/sign/");
  const f: typeof fetch = (i, init) => {
    if (mode !== "ok" && isSign(i)) {
      fake.calls.push({ method: "POST", path: "/storage/v1/object/sign/(intercepted)", search: "", apikey: null, authorization: null, body: null } as never);
      return mode === "hang" ? new Promise<Response>(() => {}) : Promise.reject(new TypeError("fetch failed"));
    }
    return fake.fetch(i, init);
  };
  const db = createClient(URL_, "k", { global: { fetch: f }, auth: { persistSession: false, autoRefreshToken: false } });
  const u = fake.addUser({ email: "asha@users.field-assist.internal", password: "pw-good", role: "admin" });
  await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  fake.calls.length = 0;
  return { fake, db };
}
const signCalls = (fake: Awaited<ReturnType<typeof setup>>["fake"]) => fake.calls.filter((c) => c.path.includes("/object/sign/"));
const signedPaths = (fake: Awaited<ReturnType<typeof setup>>["fake"]) =>
  signCalls(fake).flatMap((c) => ((c.body as { paths?: string[] } | null)?.paths ?? []) as string[]);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AC1 joint working", () => {
  it.each([
    [false, null, null, "No"],
    [null, null, null, "No"],
    [false, "TSM", "Ramesh Iyer", "No"], // stale role/name with joint_working false is not shown
    [true, "TSM", "Ramesh Iyer", "TSM · Ramesh Iyer"],
    [true, "SSO", "Priya Venkat", "SSO · Priya Venkat"],
  ])("joint_working=%s role=%s name=%s → %s", (joint_working, joint_role, joint_name, want) => {
    expect(jointOf({ joint_working, joint_role, joint_name })).toBe(want);
  });

  it.each([
    ["TSM", null],
    ["TSM", ""],
    ["SSO", null],
  ])("a missing name (%s, %j) never leaves a dangling separator", (joint_role, joint_name) => {
    const s = jointOf({ joint_working: true, joint_role, joint_name });
    expect(s).toBe(joint_role);
    expect(s).not.toMatch(/·\s*$|^\s*·/);
  });

  it("no role and no name still says joint working is on", () => {
    expect(jointOf({ joint_working: true, joint_role: null, joint_name: null })).toBe("Yes");
    expect(jointOf({ joint_working: true, joint_role: "", joint_name: "" })).toBe("Yes");
  });
});

describe("AC1 last seen", () => {
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  it.each([
    [0, "0 min ago"],
    [59_999, "0 min ago"],
    [60_000, "1 min ago"],
    [59 * 60_000, "59 min ago"],
    [60 * 60_000 - 1, "59 min ago"],
    [60 * 60_000, "60 min ago"],
    [61 * 60_000, "61 min ago"],
  ])("%i ms ago → %s", (ms, want) => {
    expect(seenOf({ last_seen: ago(ms), location_off_since: null }, NOW)).toEqual({ kind: "ago", text: want });
  });

  it("a ping in the future (clock skew) reads 0 min ago, never negative", () => {
    expect(seenOf({ last_seen: ago(-5 * 60_000), location_off_since: null }, NOW).text).toBe("0 min ago");
  });

  it("no ping today reads never today", () => {
    expect(seenOf({ last_seen: null, location_off_since: null }, NOW)).toEqual({ kind: "never", text: "never today" });
  });

  it.each([
    ["2026-12-02T18:29:00Z", "23:59"],
    ["2026-12-02T18:30:00Z", "00:00"],
    ["2026-12-03T03:30:00Z", "09:00"],
    ["2026-12-03T00:00:00Z", "05:30"],
  ])("location off since %s → %s IST, and it wins over last_seen", (off, hhmm) => {
    expect(seenOf({ last_seen: ago(60_000), location_off_since: off }, NOW)).toEqual({ kind: "off", text: `Location off since ${hhmm}` });
  });

  it("location off with no ping at all still reads location off", () => {
    expect(seenOf({ last_seen: null, location_off_since: "2026-12-03T04:00:00Z" }, NOW).kind).toBe("off");
  });
});

describe("AC1 check-in time, counts and the route link", () => {
  it.each([
    ["2026-12-02T18:29:59Z", "23:59"],
    ["2026-12-02T18:30:00Z", "00:00"],
    ["2026-12-03T18:29:00Z", "23:59"],
  ])("check-in %s shows %s IST", async (at, hhmm) => {
    const { db } = await setup([row(1, { checked_in_at: at, status: "checked_in" })]);
    expect((await loadEmployees(db, TODAY, NOW))[0]!.checkin.time).toBe(hhmm);
  });

  it("not checked in: no check-in time even when a selfie path is present", async () => {
    const { db } = await setup([row(1, { selfie_path: SELFIE })]);
    const r = (await loadEmployees(db, TODAY, NOW))[0]!;
    expect(r.checkin.time).toBeNull();
  });

  it("zero visits and orders stay 0 (not a dash, not dropped)", async () => {
    const { db } = await setup([row(1)]);
    const r = (await loadEmployees(db, TODAY, NOW))[0]!;
    expect(r.visits).toBe(0);
    expect(r.orders).toBe(0);
  });

  it("null visits/orders read as 0", async () => {
    const { db } = await setup([row(1, { visits_today: null, orders_today: 4 }), row(2, { visits_today: 2, orders_today: null }), row(3, { visits_today: null, orders_today: null })]);
    const out = await loadEmployees(db, TODAY, NOW);
    expect(out.map((r) => [r.visits, r.orders])).toEqual([[0, 4], [2, 0], [0, 0]]);
  });

  it("a non-number visits/orders (a string) is still rejected as bad_response", async () => {
    for (const extra of [{ visits_today: "3" }, { orders_today: "1" }]) {
      const { db } = await setup([row(1), row(2, extra)]);
      await expect(loadEmployees(db, TODAY, NOW)).rejects.toThrow("bad_response");
    }
  });

  it("null hq, beat and distributor read as a dash", async () => {
    const { db } = await setup([row(1, { hq: null })]);
    expect((await loadEmployees(db, TODAY, NOW))[0]).toMatchObject({ hq: "—", beat: "—", distributor: "—" });
  });

  it("an unknown status is rejected rather than rendered without a label", async () => {
    const { db } = await setup([row(1, { status: "on_leave" })]);
    await expect(loadEmployees(db, TODAY, NOW)).rejects.toThrow("bad_response");
  });

  it("a REST error is rejected as bad_response", async () => {
    const { db, fake } = await setup([row(1)]);
    fake.failNext("/rest/v1/employee_today_v", { status: 500 });
    await expect(loadEmployees(db, TODAY, NOW)).rejects.toThrow("bad_response");
  });

  it("route link: officer id and date are percent-encoded query values", async () => {
    const { db } = await setup([row(1, { id: "a&b=c d/#?" })]);
    const r = (await loadEmployees(db, "2026-12-03&x=1", NOW))[0]!;
    const u = new URL(r.route, "http://x");
    expect(u.pathname).toBe("/routes");
    expect([...u.searchParams.keys()]).toEqual(["officer", "date"]);
    expect(u.searchParams.get("officer")).toBe("a&b=c d/#?");
    expect(u.searchParams.get("date")).toBe("2026-12-03&x=1");
    // URLSearchParams form-encoding: a space is "+", reserved characters are %XX
    expect(r.route).toBe("/routes?officer=a%26b%3Dc+d%2F%23%3F&date=2026-12-03%26x%3D1");
  });

  it("route link carries the date it was given (the IST date, not UTC)", async () => {
    // 2026-12-02T20:00Z is 01:30 IST on 3 Dec; the page passes istToday(), loadEmployees must not recompute it.
    const { db } = await setup([row(1)]);
    const r = (await loadEmployees(db, "2026-12-03", new Date("2026-12-02T20:00:00Z")))[0]!;
    expect(r.route).toBe(`/routes?officer=${uuid(1)}&date=2026-12-03`);
  });
});

describe("AC2 selfie signing", () => {
  it("a path outside checkin-selfies/ is never sent for signing", async () => {
    const bad = ["visit-photos/x.jpg", "checkin-selfies", "checkin-selfies/", "/checkin-selfies/u/a.jpg", "checkin-selfiesX/a.jpg", "CHECKIN-SELFIES/u/a.jpg", ""];
    const { db, fake } = await setup(bad.map((p, i) => row(i + 1, { selfie_path: p, checked_in_at: "2026-12-03T03:45:00Z" })));
    const out = await loadEmployees(db, TODAY, NOW);
    expect(out.every((r) => r.checkin.selfieUrl === null)).toBe(true);
    expect(out.every((r) => r.checkin.time === "09:15")).toBe(true);
    expect(signCalls(fake)).toHaveLength(0);
  });

  it.each([
    ["a non-UUID officer segment", selfieOf("u", uuid(951)), false],
    ["a non-UUID file name", selfieOf(uuid(901), "a"), false],
    ["a UUID with a missing group", selfieOf("00000000-0000-4000-000000000901", uuid(951)), false],
    ["a bad date (not YYYY-MM-DD)", selfieOf(uuid(901), uuid(951), "2026-1-03"), false],
    ["a non-numeric date", selfieOf(uuid(901), uuid(951), "2026-Dec-03"), false],
    ["a date with slashes", `checkin-selfies/${uuid(901)}/2026/12/03/${uuid(951)}.jpg`, false],
    ["no date segment", `checkin-selfies/${uuid(901)}/${uuid(951)}.jpg`, false],
    ["a .png extension", selfieOf(uuid(901), uuid(951)).replace(/\.jpg$/, ".png"), false],
    ["a .jpeg extension", selfieOf(uuid(901), uuid(951)).replace(/\.jpg$/, ".jpeg"), false],
    ["a trailing segment after .jpg", `${SELFIE}/x`, false],
    ["a trailing newline", `${SELFIE}\n`, false],
    ["a Windows backslash path", SELFIE.replace(/\//g, "\\"), false],
    ["the valid lower-case path", SELFIE, true],
    ["an upper-case UUID (case-insensitive)", selfieOf("ABCDEF01-2345-4ABC-8DEF-0123456789AB", "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE"), true],
  ])("strict path rule: %s → signed=%s", async (_why, path, signed) => {
    const { db, fake } = await setup([], "ok", [path]);
    const m = await signSelfies(db, [path]);
    expect(signCalls(fake)).toHaveLength(signed ? 1 : 0);
    expect(m.has(path)).toBe(signed);
    if (signed) expect(signedPaths(fake)).toEqual([path.slice(`${SELFIE_BUCKET}/`.length)]);
  });

  it("../ traversal out of the bucket is never sent for signing", async () => {
    const trav = ["checkin-selfies/../visit-photos/off/x.jpg", "checkin-selfies/u/../../visit-audio/a.webm", "checkin-selfies/./u/a.jpg"];
    const { db, fake } = await setup([...trav.map((p, i) => row(i + 1, { selfie_path: p, checked_in_at: "2026-12-03T03:45:00Z" })), row(9, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z" })]);
    const out = await loadEmployees(db, TODAY, NOW);
    expect(out.filter((r) => r.checkin.selfieUrl).map((r) => r.id)).toEqual([uuid(9)]);
    for (const p of signedPaths(fake)) expect(p.split(/[\\/]/), p).not.toContain("..");
    for (const p of signedPaths(fake)) expect(p.split(/[\\/]/), p).not.toContain(".");
  });

  it("exactly one createSignedUrls call for N officers; duplicates collapse; expiry is 600 s", async () => {
    const rows = [
      ...Array.from({ length: 7 }, (_, i) => row(i + 1, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z" })),
      row(8, { selfie_path: SELFIE2, checked_in_at: "2026-12-03T03:45:00Z" }),
      row(9, { selfie_path: "visit-photos/x.jpg", checked_in_at: "2026-12-03T03:45:00Z" }),
      row(10),
    ];
    const { db, fake } = await setup(rows);
    const out = await loadEmployees(db, TODAY, NOW);
    const calls = signCalls(fake);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe(`/storage/v1/object/sign/${SELFIE_BUCKET}`);
    expect(SIGN_S).toBe(600);
    expect((calls[0]!.body as { expiresIn: number }).expiresIn).toBe(600);
    expect([...signedPaths(fake)].sort()).toEqual([SELFIE, SELFIE2].map((p) => p.slice(`${SELFIE_BUCKET}/`.length)).sort());
    expect(out.slice(0, 8).every((r) => r.checkin.selfieUrl?.includes("/object/sign/checkin-selfies/"))).toBe(true);
    expect(out[8]!.checkin.selfieUrl).toBeNull();
    expect(out[9]!.checkin.selfieUrl).toBeNull();
  });

  it("one missing object omits only that thumbnail", async () => {
    const { db } = await setup(
      [row(1, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z" }), row(2, { selfie_path: selfieOf(uuid(903), uuid(953)), checked_in_at: "2026-12-03T03:46:00Z" })],
      "ok",
      [SELFIE],
    );
    const [a, b] = await loadEmployees(db, TODAY, NOW);
    expect(a!.checkin.selfieUrl).toMatch(/\/object\/sign\//);
    expect(b!.checkin).toEqual({ time: "09:16", selfieUrl: null });
  });

  it("a signing HTTP error leaves the thumbnail out and the rest of the row intact", async () => {
    const r1 = row(1, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z", status: "working", visits_today: 3, orders_today: 1, beat: "Anna Nagar" });
    const { db, fake } = await setup([r1]);
    fake.failNext("/storage/v1/object/sign/", { status: 500 });
    const r = (await loadEmployees(db, TODAY, NOW))[0]!;
    expect(r).toMatchObject({ status: "working", visits: 3, orders: 1, beat: "Anna Nagar", checkin: { time: "09:15", selfieUrl: null } });
  });

  it("a network error while signing leaves the thumbnail out", async () => {
    const { db } = await setup([row(1, { selfie_path: SELFIE, checked_in_at: "2026-12-03T03:45:00Z" })], "throw");
    expect((await loadEmployees(db, TODAY, NOW))[0]!.checkin).toEqual({ time: "09:15", selfieUrl: null });
  });

  it("timeout boundary: still waiting at 3999 ms, gives up at 4000 ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db } = await setup([], "hang");
    let done = false;
    const p = signSelfies(db, [SELFIE]).then((m) => ((done = true), m));
    await vi.advanceTimersByTimeAsync(SIGN_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect((await p).size).toBe(0);
    expect(SIGN_TIMEOUT_MS).toBe(4000);
  });

  it("a fast signature clears the timeout timer (nothing left pending)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db } = await setup([]);
    const m = await signSelfies(db, [SELFIE]);
    expect(m.get(SELFIE)).toMatch(/\/object\/sign\//);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("no selfie paths → no sign call and no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db, fake } = await setup([]);
    expect((await signSelfies(db, [])).size).toBe(0);
    expect(signCalls(fake)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("volume", () => {
  it("200 officers keep view order, one sign call, every row mapped", async () => {
    const rows = Array.from({ length: 200 }, (_, i) =>
      row(i + 1, { selfie_path: i % 2 ? SELFIE : null, checked_in_at: i % 2 ? "2026-12-03T03:45:00Z" : null, status: i % 2 ? "working" : "not_checked_in", visits_today: i }),
    );
    const { db, fake } = await setup(rows);
    const out = await loadEmployees(db, TODAY, NOW);
    expect(out).toHaveLength(200);
    expect(out.map((r) => r.officer)).toEqual([...out.map((r) => r.officer)].sort());
    expect(signCalls(fake)).toHaveLength(1);
    expect(out.filter((r) => r.checkin.selfieUrl)).toHaveLength(100);
    expect(new Set(out.map((r) => r.route)).size).toBe(200);
  });
});

describe("AC1/AC3/AC4 rendered table", () => {
  const XSS = {
    full_name: `<img src=x onerror="globalThis.__xss=1">Lakshmi`,
    hq: `<script>globalThis.__xss=2</script>Madurai`,
    beat: `"><svg onload="globalThis.__xss=3">Anna Nagar`,
    distributor_name: `<iframe src="javascript:alert(4)"></iframe>Sri Meenakshi`,
    joint_name: `<b onmouseover="alert(5)">Ramesh</b>`,
  };

  async function render(rows: EmployeeRow[]) {
    const { EmployeeTable } = await import("@/app/(admin)/employees/employee-table");
    return renderToStaticMarkup(createElement(EmployeeTable, { rows }));
  }

  it("HTML/script in name, HQ, beat, distributor and joint name render as text", async () => {
    const { db } = await setup([row(1, { ...XSS, joint_working: true, joint_role: "TSM", status: "working", checked_in_at: "2026-12-03T03:45:00Z", selfie_path: SELFIE })]);
    const html = await render(await loadEmployees(db, TODAY, NOW));
    for (const tag of ["<img src=x", "<script>globalThis", "<svg onload", "<iframe", "<b onmouseover"]) expect(html).not.toContain(tag);
    expect(html).toContain("&lt;img src=x onerror=");
    expect(html).toContain("&lt;script&gt;globalThis.__xss=2&lt;/script&gt;Madurai");
    expect(html).toContain("TSM · &lt;b onmouseover=");
    // the only <img> is the selfie, and its alt holds the name as an escaped attribute
    const imgs = html.match(/<img [^>]*>/g) ?? [];
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toContain('alt="Check-in selfie of &lt;img src=x onerror=&quot;globalThis.__xss=1&quot;&gt;Lakshmi"');
  });

  it("every status has a label; Active and Inactive pills; no style attributes", async () => {
    const statuses = ["not_checked_in", "checked_in", "working", "finished"];
    const { db } = await setup(statuses.map((s, i) => row(i + 1, { status: s, active: i !== 3 })));
    const html = await render(await loadEmployees(db, TODAY, NOW));
    for (const l of ["Not checked in", "Checked in", "Working", "Finished", ">Active<", ">Inactive<"]) expect(html).toContain(l);
    expect(html).not.toContain("undefined");
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).toContain("4 officers · 1 working now");
  });

  it("zero officers: the empty message, the Add officer button, no table", async () => {
    const html = await render([]);
    expect(html).toContain("No officers yet.");
    expect(html).toContain("0 officers · 0 working now");
    expect(html).toContain("Add officer");
    expect(html).not.toContain("<table");
  });

  it("not checked in shows a dash and no image; location off renders as a pill", async () => {
    const { db } = await setup([
      row(1),
      row(2, { status: "working", checked_in_at: "2026-12-03T03:45:00Z", work_started_at: "2026-12-03T03:50:00Z", location_off_since: "2026-12-03T03:50:00Z" }),
    ]);
    const html = await render(await loadEmployees(db, TODAY, NOW));
    expect(html).not.toContain("<img");
    expect(html).toContain("—");
    expect(html).toContain("never today");
    expect(html).toMatch(/<span[^>]*>Location off since 09:20<\/span>/);
  });
});
