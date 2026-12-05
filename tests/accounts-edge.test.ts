// T1.6 edge cases (officer accounts) against the fake Supabase with the REAL auth stack: lib/auth (requireAdmin,
// assertSameOrigin), lib/supabase/server (cookie session) and lib/supabase/admin (service key from env).
// Only next/headers, next/navigation, next/cache and server-only are mocked. Companion to tests/accounts.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake, type FakeUser } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  }),
}));

const ORIGIN = "https://admin.test";
const SUPA = "http://127.0.0.1:54329";
const b64 = (n: number) => Buffer.alloc(n, 7).toString("base64");
const ENV = {
  SUPABASE_URL: SUPA,
  SUPABASE_ANON_KEY: "canary-anon-key",
  CSRF_SECRET: b64(32),
  FIELD_ASSIST_DATA_KEY: b64(32),
  FIELD_ASSIST_HASH_KEY: b64(32),
  SUPABASE_SERVICE_ROLE_KEY: "canary-service-key",
  PUBLIC_ORIGIN: ORIGIN,
};
for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);

const { headers, cookies } = await import("next/headers");
const actions = await import("@/app/(admin)/employees/account-actions");
const { AUTH_COOKIE } = await import("@/lib/supabase/server");

const DOMAIN = "users.field-assist.internal";
const PW = "Field@2468xx";
const ADMIN_PATH = "/auth/v1/admin/users";
const RPC_PATH = "/rest/v1/rpc/set_officer_active";
const MSG_FAILED = "Something went wrong. Please try again.";
const NOT_FOUND = { ok: false, error: "Not found" };

let fake: Fake;
let n = 0;
const uniq = (p: string) => `${p}${++n}`;

// ------------------------------------------------------------------------------------------------ harness
function cookieJar(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const store = {
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      if (options.maxAge === 0 || value === "") jar.delete(name);
      else jar.set(name, value);
    },
    delete: (o: string | { name: string }) => jar.delete(typeof o === "string" ? o : o.name),
  };
  vi.mocked(cookies).mockResolvedValue(store as never);
  return jar;
}
/** Request headers; pass `origin: undefined` to omit the Origin header. */
function requestHeaders(h: Record<string, string | undefined> = {}) {
  const all: Record<string, string | undefined> = { origin: ORIGIN, host: "admin.test", ...h };
  vi.mocked(headers).mockResolvedValue(new Headers(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined)) as never);
}

function addAccount(username: string, o: { role?: string | null; profileRole?: string; active?: boolean; password?: string } = {}) {
  const role = o.role === undefined ? "admin" : o.role;
  const u = fake.addUser({ email: `${username}@${DOMAIN}`, password: o.password ?? PW, ...(role ? { role } : {}) });
  (fake.state.tables.profiles ??= []).push({ id: u.id, username, full_name: "Test Person", role: o.profileRole ?? role ?? "officer", hq: null, active: o.active ?? true });
  return u;
}
const addAdmin = (o: { active?: boolean; profileRole?: string } = {}) => addAccount(uniq("adm."), { role: "admin", ...o });
const addOfficer = (o: { active?: boolean; banned?: boolean } = {}) => {
  const u = addAccount(uniq("off."), { role: "officer", active: o.active });
  if (o.banned) u.banned = true;
  return u;
};

async function passwordSession(email: string, password = PW) {
  const r = await fake.fetch(`${SUPA}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: "canary-anon-key", "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}
const encode = (session: unknown) => `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;

/** Puts `user`'s live GoTrue session into the cookie jar (as the browser would hold it after sign-in). */
async function signedInAs(user: FakeUser) {
  const s = await passwordSession(user.email);
  expect(s.status).toBe(200);
  cookieJar({ [AUTH_COOKIE]: encode(s.body) });
  requestHeaders();
}
async function asAdmin(o: { active?: boolean } = {}) {
  const a = addAdmin(o);
  await signedInAs(a);
  fake.calls.length = 0;
  return a;
}

const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};
const good = (o: Record<string, string> = {}) => form({ full_name: "Rahul Hegde", username: uniq("new."), hq: "Bengaluru", password: PW, ...o });
const adminCalls = () => fake.calls.filter((c) => c.path.startsWith(ADMIN_PATH));
const rpcCalls = () => fake.calls.filter((c) => c.path === RPC_PATH);
const profile = (id: string) => fake.state.tables.profiles!.find((r) => r.id === id)!;
const userByName = (name: string) => fake.state.users.find((u) => u.email === `${name}@${DOMAIN}`);
async function redirectOf(p: Promise<unknown>): Promise<string> {
  const e = (await p.then(() => null, (x: unknown) => x)) as { url?: string } | null;
  if (!e?.url) throw new Error(`expected a redirect, got ${String(e)}`);
  return e.url;
}
/** Captures everything written to stdout/stderr/console while `f` runs. */
async function captureOutput<T>(f: () => Promise<T>): Promise<{ out: string; result: T }> {
  const chunks: string[] = [];
  const push = (...a: unknown[]) => void chunks.push(a.map(String).join(" "));
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((c) => (push(c), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((c) => (push(c), true)),
    ...(["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(push)),
  ];
  try {
    const result = await f();
    return { out: chunks.join("\n"), result };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

function registerRpc() {
  // Stand-in for public.set_officer_active (002), as in tests/fake-supabase/server.ts.
  fake.rpc("set_officer_active", (args, { user }) => {
    if (user?.app_metadata.role !== "admin") throw new Error("not_admin");
    const row = (fake.state.tables.profiles ?? []).find((r) => r.id === args.p_id && r.role === "officer");
    if (!row) throw new Error("not_found");
    row.active = args.p_active === true;
  });
}

beforeEach(() => {
  fake = createFake();
  fake.state.tables.profiles = [];
  registerRpc();
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------------------------------------ the real stack works
describe("positive control through the real auth stack", () => {
  it("an active admin creates an officer with the service key; the RPC runs with the admin JWT, not the service key", async () => {
    await asAdmin();
    const name = uniq("ctl.");
    expect(await actions.createOfficer(null, good({ username: name }))).toEqual({ ok: true, message: `Officer ${name} created.` });
    const create = adminCalls().find((c) => c.method === "POST")!;
    expect(create.apikey).toBe("canary-service-key");
    const o = userByName(name)!;
    fake.calls.length = 0;
    expect(await actions.setOfficerActive(o.id, false)).toMatchObject({ ok: true });
    const rpc = rpcCalls()[0]!;
    expect(rpc.authorization).not.toBe("Bearer canary-service-key");
    expect(rpc.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(rpc.body).toEqual({ p_id: o.id, p_active: false });
  });
});

// ------------------------------------------------------------------------------------------------ authorization
describe("authorization: every action is refused before any GoTrue admin or RPC call", () => {
  const officerTarget = () => addOfficer();
  const run = (id: string) => [
    () => actions.createOfficer(null, good()),
    () => actions.setOfficerActive(id, false),
    () => actions.setOfficerActive(id, true),
    () => actions.resetPassword(id, form({ password: "Brand-new-pw-1" })),
  ];

  it.each([
    ["anonymous (no cookie)", async () => (cookieJar(), requestHeaders()), "/login"],
    ["an officer session", async () => signedInAs(addAccount(uniq("o.sess."), { role: "officer" })), "/login?e=role"],
    ["a JWT without a role", async () => signedInAs(addAccount(uniq("norole."), { role: null })), "/login?e=role"],
    ["a deactivated admin", async () => signedInAs(addAdmin({ active: false })), "/login?e=inactive"],
    ["an admin JWT whose profile says officer", async () => signedInAs(addAdmin({ profileRole: "officer" })), "/login?e=inactive"],
  ])("%s → redirect %s, no admin API call, no state change", async (_n, setup, where) => {
    const target = officerTarget();
    for (const f of run(target.id)) {
      await setup();
      fake.calls.length = 0;
      expect(await redirectOf(f())).toBe(where);
      expect(adminCalls()).toEqual([]);
      expect(rpcCalls()).toEqual([]);
    }
    expect(fake.state.users.filter((u) => u.email.startsWith("new."))).toEqual([]);
    expect(profile(target.id).active).toBe(true);
    expect(target.banned).toBeFalsy();
    expect(target.password).toBe(PW);
  });

  it("a forged admin cookie (bad signature) is anonymous", async () => {
    const target = officerTarget();
    const s = await passwordSession(addAdmin().email);
    const tok = String(s.body.access_token).split(".");
    const forged = { ...s.body, access_token: `${tok[0]}.${tok[1]}.${"A".repeat(tok[2]!.length)}`, refresh_token: "nope" };
    cookieJar({ [AUTH_COOKIE]: encode(forged) });
    requestHeaders();
    fake.calls.length = 0;
    expect(await redirectOf(actions.setOfficerActive(target.id, false))).toMatch(/^\/login/);
    expect(adminCalls()).toEqual([]);
    expect(profile(target.id).active).toBe(true);
  });
});

describe("CSRF: the Origin check refuses before any GoTrue admin or RPC call", () => {
  it.each([
    ["Origin missing", { origin: undefined }],
    ["Origin null", { origin: "null" }],
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["a suffix-extended Origin", { origin: `${ORIGIN}.evil.example` }],
    ["the http variant of the origin", { origin: "http://admin.test" }],
    ["a same Origin with sec-fetch-site cross-site", { origin: ORIGIN, "sec-fetch-site": "cross-site" }],
  ])("%s", async (_n, h) => {
    const target = addOfficer();
    await asAdmin();
    requestHeaders(h);
    const users = fake.state.users.length;
    for (const f of [
      () => actions.createOfficer(null, good()),
      () => actions.setOfficerActive(target.id, false),
      () => actions.resetPassword(target.id, form({ password: "Brand-new-pw-1" })),
    ]) {
      fake.calls.length = 0;
      await expect(f()).rejects.toThrow("forbidden_origin");
      expect(adminCalls()).toEqual([]);
      expect(rpcCalls()).toEqual([]);
    }
    expect(fake.state.users).toHaveLength(users);
    expect(profile(target.id).active).toBe(true);
    expect(target.password).toBe(PW);
  });
});

// ------------------------------------------------------------------------------------------------ IDOR
describe("IDOR: targets that are not an officer are Not found with no admin API call", () => {
  it.each([
    ["own id", (me: FakeUser) => me.id],
    ["own id in uppercase", (me: FakeUser) => me.id.toUpperCase()],
    ["another admin's id", () => addAdmin().id],
    ["another admin's id in uppercase", () => addAdmin().id.toUpperCase()],
    ["a deactivated admin's id", () => addAdmin({ active: false }).id],
    ["a non-UUID", () => "officer-1"],
    ["a UUID with braces", (me: FakeUser) => `{${me.id}}`],
    ["a UUID with surrounding spaces", () => ` ${addOfficer().id} `],
    ["a PostgREST filter injection", (me: FakeUser) => `${me.id},role.eq.officer`],
    ["an or() injection", () => "x)or(id.not.is.null"],
    ["a path traversal", () => "../../admin/users"],
    ["a SQL injection", () => "' or 1=1 --"],
    ["the nil UUID", () => "00000000-0000-0000-0000-000000000000"],
    ["an unknown v4 UUID", () => "11111111-1111-4111-8111-111111111111"],
  ])("%s", async (_n, idOf) => {
    const me = await asAdmin();
    const id = idOf(me);
    const before = fake.state.users.map((u) => ({ ...u }));
    fake.calls.length = 0;
    expect(await actions.setOfficerActive(id, false)).toEqual(NOT_FOUND);
    expect(await actions.setOfficerActive(id, true)).toEqual(NOT_FOUND);
    expect(await actions.resetPassword(id, form({ password: "Brand-new-pw-1" }))).toEqual(NOT_FOUND);
    expect(adminCalls()).toEqual([]);
    expect(rpcCalls()).toEqual([]);
    expect(fake.state.users).toEqual(before);
  });

  it.each([
    ["a number", 42],
    ["null", null],
    ["undefined", undefined],
    ["an object", { id: "x" }],
  ])("a non-string officerId (%s) from a forged action call is Not found", async (_n, raw) => {
    await asAdmin();
    expect(await actions.setOfficerActive(raw as never, false)).toEqual(NOT_FOUND);
    expect(await actions.resetPassword(raw as never, form({ password: "Brand-new-pw-1" }))).toEqual(NOT_FOUND);
    expect(adminCalls()).toEqual([]);
  });

  it("a non-boolean `active` from a forged call never reactivates (only `true` does)", async () => {
    await asAdmin();
    const o = addOfficer({ active: false, banned: true });
    for (const v of ["true", 1, "yes", null]) {
      expect(await actions.setOfficerActive(o.id, v as never)).toMatchObject({ ok: true, message: "Officer deactivated." });
      expect(profile(o.id).active).toBe(false);
      expect(o.banned).toBe(true);
    }
  });
});

// ------------------------------------------------------------------------------------------------ username
describe("username canonicalisation and lookalikes", () => {
  it.each([
    ["Cyrillic а in rahul", "rаhul"],
    ["fullwidth letters", "ｒａｈｕｌ"],
    ["a zero-width space inside", "ra​hul"],
    ["a soft hyphen inside", "ra­hul"],
    ["a combining accent", "rahúl"],
    ["Turkish dotted capital I", "İlker"],
    ["an inner space", "ra hul"],
    ["an inner tab", "ra\thul"],
    ["a newline", "rahul\nadmin"],
    ["a hyphen", "ra-hul"],
    ["SQL injection", "a'; drop table profiles;--"],
    ["HTML", "<b>x</b>"],
    ["a slash", "a/b.c"],
    ["only spaces", "      "],
    ["2 characters after trimming", "  ab  "],
    ["31 characters after trimming", ` ${"a".repeat(31)} `],
  ])("rejects %s with the username error and no GoTrue call", async (_n, username) => {
    await asAdmin();
    expect(await actions.createOfficer(null, good({ username }))).toEqual({ ok: false, error: "Username must be 3 to 30 characters: a-z, 0-9, _ or ." });
    expect(adminCalls()).toEqual([]);
  });

  it.each([
    ["exactly 3", "abc", "abc"],
    ["exactly 30", "b".repeat(30), "b".repeat(30)],
    ["30 with leading and trailing spaces", `  ${"c".repeat(30)}\t`, "c".repeat(30)],
    ["NBSP and ideographic spaces around", " nbsp.user　", "nbsp.user"],
    ["mixed case", "MiXeD_Case.9", "mixed_case.9"],
    ["the Kelvin sign K, which lowercases to ASCII k", "Kelvin.x", "kelvin.x"],
  ])("accepts %s and stores the canonical form", async (_n, input, stored) => {
    await asAdmin();
    expect(await actions.createOfficer(null, good({ username: input }))).toEqual({ ok: true, message: `Officer ${stored} created.` });
    const u = userByName(stored)!;
    expect(u.user_metadata.username).toBe(stored);
    expect(profile(u.id).username).toBe(stored);
  });

  it.each([
    ["upper case", "TAKEN.ONE"],
    ["padded mixed case", "  Taken.One  "],
    ["a Kelvin-sign lookalike that canonicalises to the same name", "taKen.one"],
  ])("%s collides with an existing user: Username already taken, no second account", async (_n, attempt) => {
    await asAdmin();
    expect(await actions.createOfficer(null, good({ username: "taken.one" }))).toMatchObject({ ok: true });
    expect(await actions.createOfficer(null, good({ username: attempt }))).toEqual({ ok: false, error: "Username already taken" });
    expect(fake.state.users.filter((u) => u.email === `taken.one@${DOMAIN}`)).toHaveLength(1);
  });

  it("parallel creates of the same name in different case: exactly one wins", async () => {
    await asAdmin();
    const rs = await Promise.all([actions.createOfficer(null, good({ username: "Race.Name" })), actions.createOfficer(null, good({ username: "race.NAME" }))]);
    expect(rs.filter((r) => r?.ok)).toHaveLength(1);
    expect(rs.filter((r) => r && !r.ok)).toEqual([{ ok: false, error: "Username already taken" }]);
    expect(fake.state.tables.profiles!.filter((p) => p.username === "race.name")).toHaveLength(1);
  });
});

describe("name and HQ", () => {
  it.each([
    ["SQL injection", "Robert'); DROP TABLE profiles;--", "x' OR '1'='1"],
    ["HTML/script", '<img src=x onerror="alert(1)">', "<script>alert(1)</script>"],
    ["PostgREST-ish operators", "eq.admin,role.eq.admin", "or=(role.eq.admin)"],
  ])("%s in name and HQ is stored verbatim as data and never reaches the result", async (_n, name, hq) => {
    await asAdmin();
    const username = uniq("inj.");
    const r = await actions.createOfficer(null, good({ username, full_name: name, hq }));
    expect(r).toEqual({ ok: true, message: `Officer ${username} created.` });
    const u = userByName(username)!;
    expect(u.user_metadata).toEqual({ username, full_name: name, hq });
    expect(u.app_metadata).toEqual({ role: "officer" });
    expect(fake.state.tables.profiles!.filter((p) => p.role === "admin").every((p) => String(p.username).startsWith("adm."))).toBe(true);
  });

  it.each([
    ["an 80-character name (trimmed from 82)", { full_name: ` ${"n".repeat(80)} ` }, true],
    ["an 81-character name", { full_name: "n".repeat(81) }, false],
    ["a 1-character name", { full_name: "x" }, true],
    ["a newline-only name", { full_name: "\n\r\n" }, false],
    ["an NBSP-only name", { full_name: "  " }, false],
    ["a 60-character HQ", { hq: "h".repeat(60) }, true],
    ["a 61-character HQ", { hq: "h".repeat(61) }, false],
    ["a whitespace-only HQ (becomes empty)", { hq: "   " }, true],
  ])("%s → ok=%s", async (_n, o, ok) => {
    await asAdmin();
    const r = await actions.createOfficer(null, good(o));
    expect(r?.ok).toBe(ok);
    if (!ok) expect(adminCalls()).toEqual([]);
  });

  it("a missing name field (forged FormData) is a validation error, not a crash", async () => {
    await asAdmin();
    const fd = new FormData();
    fd.set("username", uniq("nofield."));
    fd.set("password", PW);
    expect(await actions.createOfficer(null, fd)).toEqual({ ok: false, error: "Enter a name of 1 to 80 characters." });
  });

  it("a File in place of a text field is treated as empty, not stringified", async () => {
    await asAdmin();
    const fd = good();
    fd.set("password", new Blob([PW]), "pw.txt");
    expect(await actions.createOfficer(null, fd)).toEqual({ ok: false, error: "Password must be 10 to 72 characters." });
    expect(adminCalls()).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ password
describe("password length in characters and UTF-8 bytes", () => {
  const cases: [string, string, boolean][] = [
    ["9 ASCII", "a".repeat(9), false],
    ["10 ASCII", "a".repeat(10), true],
    ["72 ASCII", "a".repeat(72), true],
    ["73 ASCII", "a".repeat(73), false],
    ["36 × é = 72 bytes", "é".repeat(36), true],
    ["36 × é + a = 73 bytes", `${"é".repeat(36)}a`, false],
    ["71 ASCII + é = 72 chars, 73 bytes", `${"a".repeat(71)}é`, false],
    ["24 × € = 72 bytes", "€".repeat(24), true],
    ["18 emoji = 72 bytes", "😀".repeat(18), true],
    ["18 emoji + a = 73 bytes", `${"😀".repeat(18)}a`, false],
    ["5 emoji = 10 UTF-16 units, 20 bytes", "😀".repeat(5), true],
    ["empty", "", false],
  ];

  it.each(cases)("create: %s → ok=%s; an accepted one signs in byte-exact", async (_n, password, ok) => {
    await asAdmin();
    const username = uniq("pw.");
    const r = await actions.createOfficer(null, good({ username, password }));
    expect(r?.ok).toBe(ok);
    if (!ok) {
      expect(r).toEqual({ ok: false, error: "Password must be 10 to 72 characters." });
      expect(adminCalls()).toEqual([]);
    } else {
      expect((await passwordSession(`${username}@${DOMAIN}`, password)).status).toBe(200);
    }
  });

  it.each(cases)("reset: %s → ok=%s", async (_n, password, ok) => {
    await asAdmin();
    const o = addOfficer();
    fake.calls.length = 0;
    expect((await actions.resetPassword(o.id, form({ password })))?.ok).toBe(ok);
    expect(o.password).toBe(ok ? password : PW);
    if (!ok) expect(adminCalls()).toEqual([]);
  });

  it("the password is not trimmed: surrounding spaces are part of it", async () => {
    await asAdmin();
    const username = uniq("sp.");
    expect((await actions.createOfficer(null, good({ username, password: "  spaced-pw-1  " })))?.ok).toBe(true);
    expect((await passwordSession(`${username}@${DOMAIN}`, "  spaced-pw-1  ")).status).toBe(200);
    expect((await passwordSession(`${username}@${DOMAIN}`, "spaced-pw-1")).status).toBe(400);
  });

  it("the password is checked before the rate limiter: rejected passwords do not use up the quota", async () => {
    await asAdmin();
    for (let i = 0; i < 12; i++) expect(await actions.createOfficer(null, good({ password: "short" }))).toMatchObject({ ok: false });
    expect((await actions.createOfficer(null, good()))?.ok).toBe(true);
  });

  it("never appears in logs, stderr, console or any action result, on success and on every failure path", async () => {
    const pw = "Zq9-unique-secret-Pw";
    await asAdmin();
    const o = addOfficer();
    const { out, result } = await captureOutput(async () => {
      const rs: unknown[] = [];
      rs.push(await actions.createOfficer(null, good({ username: "leak.one", password: pw })));
      rs.push(await actions.createOfficer(null, good({ username: "leak.one", password: pw }))); // email_exists 422
      fake.failNext(ADMIN_PATH, { status: 500 });
      rs.push(await actions.createOfficer(null, good({ password: pw })));
      fake.failNext(ADMIN_PATH, { timeout: true });
      rs.push(await actions.createOfficer(null, good({ password: pw })));
      rs.push(await actions.createOfficer(null, good({ password: `${pw}${"x".repeat(60)}` }))); // too long
      rs.push(await actions.resetPassword(o.id, form({ password: pw })));
      fake.failNext(`${ADMIN_PATH}/${o.id}`, { status: 500 });
      rs.push(await actions.resetPassword(o.id, form({ password: pw })));
      rs.push(await actions.resetPassword("not-a-uuid", form({ password: pw })));
      return rs;
    });
    expect(out.length).toBeGreaterThan(0); // something was logged, so the check is meaningful
    expect(out).not.toContain(pw);
    expect(out).not.toContain("Zq9-unique");
    expect(JSON.stringify(result)).not.toContain(pw);
    for (const line of out.split("\n").filter((l) => l.startsWith("{"))) {
      const rec = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(rec).every((k) => ["severity", "msg", "action", "status", "code", "reqId", "route", "ms"].includes(k)), line).toBe(true);
    }
    expect(fake.state.users.every((u) => !JSON.stringify(u.user_metadata).includes(pw) && !JSON.stringify(u.app_metadata).includes(pw))).toBe(true);
    expect(JSON.stringify(fake.state.tables)).not.toContain(pw);
  });
});

// ------------------------------------------------------------------------------------------------ roles
describe("role: only ever officer, only in app_metadata", () => {
  it("client-supplied role, app_metadata, user_metadata, email and id fields are all ignored", async () => {
    await asAdmin();
    const username = uniq("role.");
    const fd = good({ username });
    fd.set("role", "admin");
    fd.append("role", "service_role");
    fd.set("app_metadata", JSON.stringify({ role: "admin" }));
    fd.set("user_metadata", JSON.stringify({ role: "admin" }));
    fd.set("app_metadata[role]", "admin");
    fd.set("user_metadata.role", "admin");
    fd.set("email", "boss@users.field-assist.internal");
    fd.set("id", "00000000-0000-4000-8000-000000000001");
    fd.set("email_confirm", "false");
    expect((await actions.createOfficer(null, fd))?.ok).toBe(true);
    const body = adminCalls().find((c) => c.method === "POST")!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["app_metadata", "email", "email_confirm", "password", "user_metadata"]);
    expect(body.email).toBe(`${username}@${DOMAIN}`);
    expect(body.email_confirm).toBe(true);
    expect(body.app_metadata).toEqual({ role: "officer" });
    expect(Object.keys(body.user_metadata as object).sort()).toEqual(["full_name", "hq", "username"]);
    const u = userByName(username)!;
    expect(u.user_metadata).not.toHaveProperty("role");
    expect(profile(u.id).role).toBe("officer");
  });

  it("a name or HQ of 'admin' does not affect the role", async () => {
    await asAdmin();
    const username = uniq("adminish.");
    await actions.createOfficer(null, good({ username, full_name: "admin", hq: "admin" }));
    expect(userByName(username)!.app_metadata).toEqual({ role: "officer" });
  });

  it("a reset never sends anything but the password (no role or metadata change)", async () => {
    await asAdmin();
    const o = addOfficer();
    const fd = form({ password: "Brand-new-pw-1", role: "admin", app_metadata: '{"role":"admin"}', ban_duration: "none", email: "x@y.z" });
    fake.calls.length = 0;
    expect((await actions.resetPassword(o.id, fd))?.ok).toBe(true);
    expect(adminCalls().map((c) => c.body)).toEqual([{ password: "Brand-new-pw-1" }, { ban_duration: "876000h" }, { ban_duration: "none" }]); // password, then sign-out everywhere (ban + restore)
    expect(o.app_metadata).toEqual({ role: "officer" });
  });

  it("deactivate and reactivate send only ban_duration", async () => {
    await asAdmin();
    const o = addOfficer();
    fake.calls.length = 0;
    await actions.setOfficerActive(o.id, false);
    await actions.setOfficerActive(o.id, true);
    expect(adminCalls().map((c) => c.body)).toEqual([{ ban_duration: "876000h" }, { ban_duration: "none" }]);
  });
});

// ------------------------------------------------------------------------------------------------ failures
describe("partial failures roll back", () => {
  it.each([
    ["deactivate, ban 500", true, { status: 500 }],
    ["deactivate, ban 422", true, { status: 422 }],
    ["deactivate, ban timeout", true, { timeout: true as const }],
    ["reactivate, unban 500", false, { status: 500 }],
    ["reactivate, unban 404", false, { status: 404 }],
  ])("%s: profile restored, user ban unchanged, generic error, error logged", async (_n, startActive, failure) => {
    await asAdmin();
    const o = addOfficer({ active: startActive, banned: !startActive });
    fake.calls.length = 0;
    fake.failNext(`${ADMIN_PATH}/${o.id}`, failure);
    const { out, result } = await captureOutput(() => actions.setOfficerActive(o.id, !startActive));
    expect(result).toEqual({ ok: false, error: MSG_FAILED });
    expect(profile(o.id).active).toBe(startActive);
    expect(!!o.banned).toBe(!startActive);
    expect(rpcCalls().map((c) => (c.body as { p_active: boolean }).p_active)).toEqual([!startActive, startActive]);
    expect(out).toContain('"severity":"error"');
    expect(out).toContain("officer_ban_failed");
  });

  it("the RPC failing first leaves everything as it was and makes no admin call", async () => {
    await asAdmin();
    const o = addOfficer();
    fake.calls.length = 0;
    fake.failNext(RPC_PATH, { status: 500 });
    expect(await actions.setOfficerActive(o.id, false)).toEqual({ ok: false, error: MSG_FAILED });
    expect(adminCalls()).toEqual([]);
    expect(profile(o.id).active).toBe(true);
  });

  it("the RPC timing out is a generic error, not a throw", async () => {
    await asAdmin();
    const o = addOfficer();
    fake.failNext(RPC_PATH, { timeout: true });
    expect(await actions.setOfficerActive(o.id, false)).toEqual({ ok: false, error: MSG_FAILED });
    expect(o.banned).toBeFalsy();
  });

  it("the ban AND the compensating RPC both failing still return the generic error (no throw)", async () => {
    await asAdmin();
    const o = addOfficer();
    let rpcN = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === RPC_PATH && ++rpcN === 2) throw new TypeError("fetch failed");
      if (url.pathname === `${ADMIN_PATH}/${o.id}`) return new Response(JSON.stringify({ msg: "down" }), { status: 503 });
      return fake.fetch(input, init);
    });
    expect(await actions.setOfficerActive(o.id, false)).toEqual({ ok: false, error: MSG_FAILED });
    expect(rpcN).toBe(2);
  });

  it("an RPC not_found (officer removed between check and RPC) is Not found, no admin call", async () => {
    await asAdmin();
    const o = addOfficer();
    fake.rpc("set_officer_active", () => {
      throw new Error("not_found");
    });
    fake.calls.length = 0;
    expect(await actions.setOfficerActive(o.id, false)).toEqual(NOT_FOUND);
    expect(adminCalls()).toEqual([]);
  });
});

describe("double submit and parallel toggles stay consistent", () => {
  const consistent = (o: FakeUser) => expect({ active: profile(o.id).active, banned: !!o.banned }).toSatisfy((s: { active: boolean; banned: boolean }) => s.active === !s.banned);

  it("a double-submitted deactivate: both settle, inactive and banned", async () => {
    await asAdmin();
    const o = addOfficer();
    const rs = await Promise.all([actions.setOfficerActive(o.id, false), actions.setOfficerActive(o.id, false)]);
    expect(rs.every((r) => r?.ok)).toBe(true);
    expect(profile(o.id).active).toBe(false);
    expect(o.banned).toBe(true);
  });

  it("a double-submitted reactivate: active and unbanned", async () => {
    await asAdmin();
    const o = addOfficer({ active: false, banned: true });
    await Promise.all([actions.setOfficerActive(o.id, true), actions.setOfficerActive(o.id, true)]);
    expect(profile(o.id).active).toBe(true);
    expect(o.banned).toBe(false);
  });

  it("parallel deactivate + reactivate, lock-step: profile and ban agree", async () => {
    await asAdmin();
    const o = addOfficer();
    await Promise.all([actions.setOfficerActive(o.id, false), actions.setOfficerActive(o.id, true)]);
    consistent(o);
  });

  it.each([
    ["the ban is slow", "876000h"],
    ["the unban is slow", "none"],
  ])("parallel deactivate + reactivate where %s (RPCs in request order, bans in reverse): profile and ban still agree", async (_n, slow) => {
    await asAdmin();
    const o = addOfficer({ active: slow === "none", banned: slow !== "none" });
    // Deterministic interleaving: the first request's RPC lands, then the second request runs to completion, then the
    // first request's ban/unban lands (two admins, or one admin's two tabs, clicking at the same moment).
    let firstRpcDone!: () => void;
    const rpcLanded = new Promise<void>((r) => (firstRpcDone = r));
    let secondDone!: () => void;
    const secondFinished = new Promise<void>((r) => (secondDone = r));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = req.method === "GET" ? "" : await req.clone().text();
      if (req.method === "PUT" && path.startsWith(ADMIN_PATH) && body.includes(slow)) await secondFinished;
      const res = await fake.fetch(req);
      if (path === RPC_PATH && body.includes(`"p_active":${slow === "none"}`)) firstRpcDone();
      return res;
    });
    const [first, second] = slow === "876000h" ? [false, true] : [true, false];
    const a = actions.setOfficerActive(o.id, first);
    await rpcLanded;
    const b = await actions.setOfficerActive(o.id, second);
    secondDone();
    const r = await a;
    expect([r?.ok, b?.ok]).toEqual([true, true]);
    consistent(o);
  });

  it("two admins toggling the same officer in sequence end in the last requested state", async () => {
    const o = addOfficer();
    const a1 = addAdmin();
    const a2 = addAdmin();
    await signedInAs(a1);
    expect((await actions.setOfficerActive(o.id, false))?.ok).toBe(true);
    await signedInAs(a2);
    expect((await actions.setOfficerActive(o.id, true))?.ok).toBe(true);
    expect(profile(o.id).active).toBe(true);
    expect(o.banned).toBe(false);
  });
});

describe("create rate limit: 10 a minute per admin", () => {
  it("the 10th create succeeds, the 11th is refused with no GoTrue call, and another admin is unaffected", async () => {
    await asAdmin();
    const rs = [];
    for (let i = 0; i < 10; i++) rs.push(await actions.createOfficer(null, good()));
    expect(rs.map((r) => r?.ok)).toEqual(Array(10).fill(true));
    fake.calls.length = 0;
    expect(await actions.createOfficer(null, good())).toEqual({ ok: false, error: "Too many new officers. Try again in a minute." });
    expect(adminCalls()).toEqual([]);
    await asAdmin();
    expect((await actions.createOfficer(null, good()))?.ok).toBe(true);
  });

  it("the window slides: after a minute the admin can create again", async () => {
    const t0 = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      await asAdmin();
      for (let i = 0; i < 10; i++) await actions.createOfficer(null, good());
      expect((await actions.createOfficer(null, good()))?.ok).toBe(false);
      spy.mockReturnValue(t0 + 59_999);
      expect((await actions.createOfficer(null, good()))?.ok).toBe(false);
      spy.mockReturnValue(t0 + 60_001);
      expect((await actions.createOfficer(null, good()))?.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("11 parallel creates: at most 10 accounts", async () => {
    await asAdmin();
    const before = fake.state.users.length;
    const rs = await Promise.all(Array.from({ length: 11 }, () => actions.createOfficer(null, good())));
    expect(rs.filter((r) => r?.ok)).toHaveLength(10);
    expect(fake.state.users.length - before).toBe(10);
  });

  it("reset and toggle are not limited by the create quota", async () => {
    await asAdmin();
    for (let i = 0; i < 10; i++) await actions.createOfficer(null, good());
    const o = addOfficer();
    expect((await actions.resetPassword(o.id, form({ password: "Brand-new-pw-1" })))?.ok).toBe(true);
    expect((await actions.setOfficerActive(o.id, false))?.ok).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ effect on login
describe("effect on GoTrue sign-in (field app login)", () => {
  it("deactivated → password sign-in refused (user_banned); reactivated → allowed again", async () => {
    await asAdmin();
    const o = addOfficer();
    expect((await passwordSession(o.email)).status).toBe(200);
    await actions.setOfficerActive(o.id, false);
    const refused = await passwordSession(o.email);
    expect(refused.status).toBe(400);
    expect(refused.body.error_code).toBe("user_banned");
    expect(refused.body).not.toHaveProperty("access_token");
    await actions.setOfficerActive(o.id, true);
    expect((await passwordSession(o.email)).status).toBe(200);
  });

  it("a password reset on a deactivated officer does not unban: the new password is refused until reactivation", async () => {
    await asAdmin();
    const o = addOfficer();
    await actions.setOfficerActive(o.id, false);
    expect((await actions.resetPassword(o.id, form({ password: "Brand-new-pw-1" })))?.ok).toBe(true);
    expect((await passwordSession(o.email, "Brand-new-pw-1")).body.error_code).toBe("user_banned");
    await actions.setOfficerActive(o.id, true);
    expect((await passwordSession(o.email, "Brand-new-pw-1")).status).toBe(200);
    expect((await passwordSession(o.email, PW)).status).toBe(400);
  });

  it("a live officer refresh token stops working after deactivation and works again only via a new sign-in", async () => {
    await asAdmin();
    const o = addOfficer();
    const s = await passwordSession(o.email);
    await actions.setOfficerActive(o.id, false);
    const r = await fake.fetch(`${SUPA}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: "canary-anon-key", "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: s.body.refresh_token }),
    });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error_code: string }).error_code).toBe("user_banned");
  });

  it("a newly created officer can sign in, with the canonical username, case-insensitively", async () => {
    await asAdmin();
    await actions.createOfficer(null, good({ username: "Login.Check" }));
    expect((await passwordSession(`LOGIN.check@${DOMAIN}`)).status).toBe(200);
  });
});
