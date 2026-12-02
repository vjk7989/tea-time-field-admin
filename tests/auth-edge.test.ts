// T1.5b edge cases (admin auth): middleware session checks against the fake GoTrue (officer, forged, expired,
// revoked, outage), cookie flags and chunks, session fixation in the login action, logout CSRF, requireAdmin for
// inactive and role-changed admins, rate-limit boundaries, the sliding window and concurrency. Companion to
// tests/auth.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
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
const { redirect } = await import("next/navigation");
const { NextRequest } = await import("next/server");
const { middleware } = await import("@/middleware");
const { login, logout } = await import("@/app/(auth)/login/actions");
const auth = await import("@/lib/auth");
const { MSG_REFUSED, MSG_UNAVAILABLE, MSG_WRONG, attemptLogin, requireAdmin } = auth;
const { AUTH_COOKIE, forceCookieOptions } = await import("@/lib/supabase/server");
const { createClient } = await import("@supabase/supabase-js");

// ------------------------------------------------------------------------------------------------ harness
type Write = { name: string; value: string; options: Record<string, unknown> };
/** A cookies() store: `jar` is what the browser would hold afterwards, `writes` every set/delete with its options. */
function cookieStore(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const writes: Write[] = [];
  const store = {
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      writes.push({ name, value, options });
      if (options.maxAge === 0 || value === "") jar.delete(name);
      else jar.set(name, value);
    },
    delete: (o: string | { name: string }) => {
      const name = typeof o === "string" ? o : o.name;
      writes.push({ name, value: "", options: typeof o === "string" ? {} : { ...o, deleted: true } });
      jar.delete(name);
    },
  };
  vi.mocked(cookies).mockResolvedValue(store as never);
  return { jar, writes, header: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
}

let ipN = 0;
const freshIp = () => `198.51.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;
function requestHeaders(h: Record<string, string> = {}) {
  vi.mocked(headers).mockResolvedValue(new Headers({ origin: ORIGIN, host: "admin.test", "x-forwarded-for": freshIp(), ...h }) as never);
}

let fake: Fake;
let n = 0;
const uniq = (p: string) => `${p}${++n}`;
function addAdmin(username: string, opts: { role?: string | null; active?: boolean; profileRole?: string; password?: string; meta?: Record<string, unknown> } = {}) {
  const role = opts.role === undefined ? "admin" : opts.role;
  const u = fake.addUser({
    email: `${username}@users.field-assist.internal`,
    password: opts.password ?? "pw-good",
    ...(role ? { role } : {}),
    user_metadata: opts.meta,
  });
  (fake.state.tables.profiles ??= []).push({ id: u.id, username, full_name: "Asha K", role: opts.profileRole ?? role ?? "admin", hq: null, active: opts.active ?? true });
  return u;
}

const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  const e = (await p.then(() => null, (x: unknown) => x)) as { url?: string } | null;
  if (!e?.url) throw new Error(`expected a redirect, got ${String(e)}`);
  return e.url;
}

/** Signs in through the real login action; returns the cookie jar holding the session. */
async function signedIn(username: string, password = "pw-good") {
  const c = cookieStore();
  requestHeaders();
  expect(await redirectOf(login(null, form({ username, password, next: "/" })))).toBe("/");
  expect([...c.jar.keys()].some((k) => k.startsWith(AUTH_COOKIE))).toBe(true);
  return c;
}

const decode = (cookieValue: string) => JSON.parse(Buffer.from(cookieValue.replace(/^base64-/, ""), "base64url").toString("utf8"));
const encode = (session: unknown) => `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
const joined = (jar: Map<string, string>) =>
  [...jar]
    .filter(([k]) => k.startsWith(AUTH_COOKIE))
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([, v]) => v)
    .join("");

async function passwordSession(email: string, password = "pw-good") {
  const r = await fake.fetch(`${SUPA}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: "canary-anon-key", "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(r.status).toBe(200);
  return (await r.json()) as { access_token: string; refresh_token: string; expires_at: number; user: { id: string } };
}

function mw(path: string, init: { cookie?: string; method?: string; headers?: Record<string, string> } = {}) {
  const h: Record<string, string> = { ...init.headers };
  if (init.cookie) h.cookie = init.cookie;
  return middleware(new NextRequest(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers: h }));
}
const setCookies = (res: Response) => res.headers.getSetCookie().filter((c) => c.startsWith(AUTH_COOKIE));
const isPassThrough = (res: Response) => res.headers.get("x-middleware-next") === "1";

function expectFlags(raw: string) {
  expect(raw).toMatch(/;\s*HttpOnly/i);
  expect(raw).toMatch(/;\s*Secure/i);
  expect(raw).toMatch(/;\s*SameSite=Lax/i);
  expect(raw).toMatch(/;\s*Path=\/(;|$)/i);
  expect(raw).not.toMatch(/;\s*Domain=/i);
}

beforeEach(() => {
  fake = createFake();
  vi.stubGlobal("fetch", fake.fetch);
  vi.mocked(redirect).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ------------------------------------------------------------------------------------------------ cookie flags §2.2
describe("auth cookie flags (§2.2)", () => {
  it("forceCookieOptions overrides weaker library options and drops any Domain, keeping maxAge", () => {
    const out = forceCookieOptions({ domain: "evil.com", secure: false, httpOnly: false, sameSite: "none", path: "/x", maxAge: 5 });
    expect(out).toEqual({ secure: true, httpOnly: true, sameSite: "lax", path: "/", maxAge: 5 });
    expect(forceCookieOptions()).toEqual({ secure: true, httpOnly: true, sameSite: "lax", path: "/" });
    expect(forceCookieOptions(undefined)).not.toHaveProperty("domain");
  });

  it("login writes only __Host-fa-auth* cookies, all HttpOnly, Secure, SameSite=lax, Path=/, no Domain", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const c = await signedIn(name);
    const live = c.writes.filter((w) => w.value !== "");
    expect(live.length).toBeGreaterThan(0);
    for (const w of live) {
      expect(w.name.startsWith("__Host-fa-auth")).toBe(true);
      expect(w.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
      expect(w.options).not.toHaveProperty("domain");
    }
  });

  it("a session too large for one cookie is chunked; every chunk is flagged and logout deletes every chunk", async () => {
    const name = uniq("asha.");
    addAdmin(name, { meta: { blob: "x".repeat(6000) } });
    const c = await signedIn(name);
    const chunks = [...c.jar.keys()].filter((k) => k.startsWith(AUTH_COOKIE));
    expect(chunks.length).toBeGreaterThan(1);
    for (const w of c.writes.filter((x) => x.value !== "")) expect(w.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    requestHeaders();
    expect(await redirectOf(logout())).toBe("/login");
    expect([...c.jar.keys()].filter((k) => k.startsWith(AUTH_COOKIE))).toEqual([]);
    for (const w of c.writes.filter((x) => x.value === "")) expect(w.options).toMatchObject({ secure: true, path: "/" }); // __Host- deletes need both
  });
});

// ------------------------------------------------------------------------------------------------ middleware §2.3
describe("middleware session checks (§2.3)", () => {
  it("no cookie: never calls GoTrue", async () => {
    await mw("/employees");
    await mw("/login");
    expect(fake.calls).toEqual([]);
  });

  it("an active admin passes through on / and is bounced from GET /login to /, but a POST /login (action) passes", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const c = await signedIn(name);
    expect(isPassThrough(await mw("/", { cookie: c.header() }))).toBe(true);
    const r = await mw("/login", { cookie: c.header() });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(isPassThrough(await mw("/login", { cookie: c.header(), method: "POST" }))).toBe(true);
  });

  it("an officer session cookie on an admin page: GoTrue session revoked, every auth cookie chunk cleared, /login?e=role", async () => {
    const off = fake.addUser({ email: "field.x@users.field-assist.internal", password: "pw-good", role: "officer", user_metadata: { blob: "y".repeat(5000) } });
    const s = await passwordSession(off.email);
    const value = encode(s);
    const chunked = { [`${AUTH_COOKIE}.0`]: value.slice(0, 3000), [`${AUTH_COOKIE}.1`]: value.slice(3000) };
    const r = await mw("/employees", { cookie: Object.entries(chunked).map(([k, v]) => `${k}=${v}`).join("; ") });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?e=role`);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    const cleared = setCookies(r);
    for (const k of Object.keys(chunked)) {
      const raw = cleared.find((x) => x.startsWith(`${k}=`));
      expect(raw, k).toBeDefined();
      expect(raw).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
      expectFlags(raw!);
    }
    expect(fake.calls.some((x) => x.path === "/auth/v1/logout")).toBe(true);
    expect(Object.keys(fake.state.sessions)).toEqual([]);
  });

  it("a JWT with no app_metadata.role is treated like a wrong role", async () => {
    const u = fake.addUser({ email: "norole.x@users.field-assist.internal", password: "pw-good" });
    const r = await mw("/", { cookie: `${AUTH_COOKIE}=${encode(await passwordSession(u.email))}` });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?e=role`);
  });

  it("a forged JWT (officer token with role patched to admin, signature kept) is a clean redirect to /login", async () => {
    const off = fake.addUser({ email: "field.y@users.field-assist.internal", password: "pw-good", role: "officer" });
    const s = await passwordSession(off.email);
    const [h, p, sig] = s.access_token.split(".");
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    payload.app_metadata = { role: "admin" };
    const forged = { ...s, access_token: `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`, user: { ...s.user, app_metadata: { role: "admin" } } };
    const r = await mw("/employees", { cookie: `${AUTH_COOKIE}=${encode(forged)}` });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Femployees`);
  });

  it("an alg:none JWT is rejected", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    const s = await passwordSession(u.email);
    const [, p] = s.access_token.split(".");
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${p}.`;
    const r = await mw("/", { cookie: `${AUTH_COOKIE}=${encode({ ...s, access_token: none })}` });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login`);
  });

  it("an expired access token with a live refresh token is refreshed: new flagged cookie, request passes", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    const s = await passwordSession(u.email);
    const r = await mw("/", { cookie: `${AUTH_COOKIE}=${encode({ ...s, expires_at: Math.floor(Date.now() / 1000) - 60 })}` });
    expect(isPassThrough(r)).toBe(true);
    const sc = setCookies(r);
    expect(sc.length).toBeGreaterThan(0);
    for (const raw of sc) expectFlags(raw);
    expect(decode(sc[0]!.split(";")[0]!.split("=").slice(1).join("=")).refresh_token).not.toBe(s.refresh_token);
  });

  it("an expired access token whose refresh token was already used (or revoked) → /login, not a 500", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    const s = await passwordSession(u.email);
    const expired = `${AUTH_COOKIE}=${encode({ ...s, expires_at: Math.floor(Date.now() / 1000) - 60 })}`;
    expect(isPassThrough(await mw("/", { cookie: expired }))).toBe(true); // rotates the refresh token
    const r = await mw("/employees", { cookie: expired }); // replay
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Femployees`);
  });

  it("a cookie replayed after GoTrue logout → /login", async () => {
    const name = uniq("asha.");
    const c = await (async () => (addAdmin(name), signedIn(name)))();
    const before = c.header();
    requestHeaders();
    await redirectOf(logout());
    const r = await mw("/", { cookie: before });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login`);
  });

  it.each([{ timeout: true } as const, { status: 502 }, { status: 503 }, { status: 504 }])(
    "GoTrue outage (%j) on getUser → 503 with Retry-After and CSP, session cookies untouched",
    async (failure) => {
      const name = uniq("asha.");
      addAdmin(name);
      const c = await signedIn(name);
      fake.failNext("/auth/v1/user", failure);
      const r = await mw("/employees", { cookie: c.header() });
      expect(r.status).toBe(503);
      expect(r.headers.get("retry-after")).toBe("5");
      expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(setCookies(r)).toEqual([]);
      expect(await r.text()).not.toMatch(/fetch|timeout|127\.0\.0\.1|stack/i);
      expect(isPassThrough(await mw("/", { cookie: c.header() }))).toBe(true); // recovers on the next request
    },
  );

  it("redirects use PUBLIC_ORIGIN, never a spoofed Host or X-Forwarded-Host", async () => {
    const r = await mw("/employees", { headers: { "x-forwarded-host": "evil.example", host: "evil.example" } });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Femployees`);
  });

  it.each([
    ["/", "/login"],
    ["/employees", "/login?next=%2Femployees"],
    ["/employees?x=1", "/login?next=%2Femployees"],
    ["/employees/123", "/login"],
    ["/reports/2026/12", "/login"],
    ["/analytics/", "/login"],
  ])("anonymous %s → %s", async (path, to) => {
    const r = await mw(path);
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}${to}`);
  });

  it.each(["/employeesX", "/routes-old", "/visitsx/1", "/secret", "/login/x"])("anonymous non-admin path %s falls through (404 later), with CSP", async (path) => {
    const r = await mw(path);
    expect(isPassThrough(r)).toBe(true);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it.each(["/api", "/api/", "/api/chat", "/api/x/y?z=1"])("anonymous %s → 401 JSON with CSP", async (path) => {
    const r = await mw(path, { method: "POST" });
    expect(r.status).toBe(401);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(await r.json()).toEqual({ error: "unauthorized" });
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("/apix is not the API (falls through)", async () => {
    expect(isPassThrough(await mw("/apix"))).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ requireAdmin
describe("requireAdmin (layout) for a session that changed after sign-in", () => {
  it("returns the admin for an active admin", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    await signedIn(name);
    await expect(requireAdmin()).resolves.toEqual({ id: u.id, username: name, fullName: "Asha K" });
  });

  it("an admin deactivated mid-session: GoTrue session revoked and redirect /login?e=inactive", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    await signedIn(name);
    fake.state.tables.profiles!.find((p) => p.id === u.id)!.active = false;
    expect(await redirectOf(requireAdmin())).toBe("/login?e=inactive");
    expect(fake.calls.some((c) => c.path === "/auth/v1/logout")).toBe(true);
    expect(Object.keys(fake.state.sessions)).toEqual([]);
  });

  it("an admin whose role changed to officer mid-session: redirect /login?e=role and session revoked", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    await signedIn(name);
    u.app_metadata = { role: "officer" };
    expect(await redirectOf(requireAdmin())).toBe("/login?e=role");
    expect(Object.keys(fake.state.sessions)).toEqual([]);
  });

  it("a profile whose role column is officer (JWT still admin) is refused", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    await signedIn(name);
    fake.state.tables.profiles!.find((p) => p.id === u.id)!.role = "officer";
    expect(await redirectOf(requireAdmin())).toBe("/login?e=inactive");
  });

  it("a deleted profile row is refused", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    await signedIn(name);
    fake.state.tables.profiles = fake.state.tables.profiles!.filter((p) => p.id !== u.id);
    expect(await redirectOf(requireAdmin())).toBe("/login?e=inactive");
  });

  it("no session → /login; an unreadable profile fails closed (throws, no admin returned)", async () => {
    cookieStore();
    expect(await redirectOf(requireAdmin())).toBe("/login");
    const name = uniq("asha.");
    addAdmin(name);
    await signedIn(name);
    fake.failNext("/rest/v1/profiles", { status: 500 });
    await expect(requireAdmin()).rejects.toThrow("profile_unavailable");
  });
});

// ------------------------------------------------------------------------------------------------ login action
describe("login action: fixation, enumeration, next, origin", () => {
  it("session fixation: a planted valid session (another admin) and stray chunks are dropped; the new session is the victim's", async () => {
    const attacker = addAdmin(uniq("mallory."));
    const victim = uniq("asha.");
    const v = addAdmin(victim);
    const planted = encode(await passwordSession(attacker.email));
    const c = cookieStore({ [AUTH_COOKIE]: planted, [`${AUTH_COOKIE}.0`]: "stale0", [`${AUTH_COOKIE}.7`]: "stale7", theme: "dark" });
    requestHeaders();
    expect(await redirectOf(login(null, form({ username: victim, password: "pw-good", next: "/" })))).toBe("/");
    expect(c.jar.get("theme")).toBe("dark");
    expect([...c.jar.values()]).not.toContain("stale0");
    expect([...c.jar.values()]).not.toContain("stale7");
    expect([...c.jar.values()]).not.toContain(planted);
    expect(decode(joined(c.jar)).user.id).toBe(v.id);
  });

  it("a failed login also leaves no auth cookie, even if one was planted", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const c = cookieStore({ [AUTH_COOKIE]: "planted" });
    requestHeaders();
    expect(await login(null, form({ username: name, password: "nope", next: "/" }))).toEqual({ error: MSG_WRONG });
    expect([...c.jar.keys()].filter((k) => k.startsWith(AUTH_COOKIE))).toEqual([]);
  });

  it("enumeration: unknown user, wrong password and malformed name return deep-equal results", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const results = [];
    for (const username of [name, uniq("ghost."), "ab", "a".repeat(200)]) {
      cookieStore();
      requestHeaders();
      results.push(await login(null, form({ username, password: "nope", next: "/" })));
    }
    for (const r of results) expect(r).toEqual({ error: MSG_WRONG });
  });

  it.each([
    "//evil.com",
    "/\\evil.com",
    "\\\\evil.com",
    "%2F%2Fevil.com",
    "/%2F%2Fevil.com",
    "/ /evil.com",
    " /routes",
    "/routes ",
    "/routes\t",
    "/routes\n",
    "/routes?x=1",
    "/routes#frag",
    "/routes/",
    "/ROUTES",
    "／／evil.com",
    "/ｒoutes",
    "https:evil.com",
    "/routes/../..//evil.com",
    "/%2e%2e/evil",
    "",
  ])("next %j posted directly to the action → /", async (next) => {
    const name = uniq("asha.");
    addAdmin(name);
    cookieStore();
    requestHeaders();
    expect(await redirectOf(login(null, form({ username: name, password: "pw-good", next })))).toBe("/");
  });

  it("a missing next field → /; an allow-listed one is kept", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    cookieStore();
    requestHeaders();
    expect(await redirectOf(login(null, form({ username: name, password: "pw-good" })))).toBe("/");
    cookieStore();
    requestHeaders();
    expect(await redirectOf(login(null, form({ username: name, password: "pw-good", next: "/analytics" })))).toBe("/analytics");
  });

  it.each([{ origin: undefined }, { origin: "null" }, { origin: "https://evil.example" }, { origin: ORIGIN, "sec-fetch-site": "cross-site" }])(
    "login with %j is refused before any GoTrue call and before touching cookies",
    async (h) => {
      const c = cookieStore({ [AUTH_COOKIE]: "keep" });
      const hs = new Headers({ host: "admin.test" });
      for (const [k, v] of Object.entries(h)) if (v !== undefined) hs.set(k, v);
      vi.mocked(headers).mockResolvedValue(hs as never);
      await expect(login(null, form({ username: "asha.x", password: "pw-good" }))).rejects.toThrow("forbidden_origin");
      expect(fake.calls).toEqual([]);
      expect(c.writes).toEqual([]);
    },
  );

  it("username or password sent as a File → generic message, no GoTrue call", async () => {
    cookieStore();
    requestHeaders();
    const f = form({ next: "/" });
    f.set("username", new Blob(["asha"]), "u.txt");
    f.set("password", "pw-good");
    expect(await login(null, f)).toEqual({ error: MSG_UNAVAILABLE });
    expect(fake.calls).toEqual([]);
  });

  it("the password is never passed to the logger", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const cons = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const name = uniq("asha.");
    addAdmin(name);
    cookieStore();
    requestHeaders();
    try {
      expect(await login(null, form({ username: name, password: "Very-Secret-77", next: "/" }))).toEqual({ error: MSG_WRONG });
      const all = JSON.stringify([out.mock.calls, err.mock.calls, ...cons.map((c) => c.mock.calls)]);
      expect(all).toContain("login_failed"); // the failure was logged...
      expect(all).not.toContain("Very-Secret-77"); // ...without the password
    } finally {
      for (const s of [out, err, ...cons]) s.mockRestore();
    }
  });
});

// ------------------------------------------------------------------------------------------------ logout CSRF
describe("logout action: CSRF and replay", () => {
  it.each([{}, { origin: "null" }, { origin: "https://evil.example" }, { origin: `${ORIGIN}.evil.example` }, { origin: ORIGIN, "sec-fetch-site": "cross-site" }])(
    "logout with %j: refused, session still live, cookies untouched",
    async (h) => {
      const name = uniq("asha.");
      addAdmin(name);
      const c = await signedIn(name);
      const writes = c.writes.length;
      const hs = new Headers({ host: "admin.test" });
      for (const [k, v] of Object.entries(h)) hs.set(k, v);
      vi.mocked(headers).mockResolvedValue(hs as never);
      await expect(logout()).rejects.toThrow("forbidden_origin");
      expect(c.writes.length).toBe(writes);
      expect(Object.keys(fake.state.sessions)).toHaveLength(1);
      expect(fake.calls.some((x) => x.path === "/auth/v1/logout")).toBe(false);
    },
  );

  it("same-origin logout revokes at GoTrue, clears cookies and redirects; a second (other tab) logout still lands on /login", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const c = await signedIn(name);
    const old = c.header();
    requestHeaders({ "sec-fetch-site": "same-origin" });
    expect(await redirectOf(logout())).toBe("/login");
    expect(Object.keys(fake.state.sessions)).toEqual([]);
    expect(c.header()).toBe("");
    // tab 2 still holds the old cookie
    cookieStore(Object.fromEntries(old.split("; ").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)])));
    requestHeaders();
    expect(await redirectOf(logout())).toBe("/login");
  });

  it("logout while GoTrue is down still clears the local cookies and redirects", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const c = await signedIn(name);
    fake.failNext("/auth/v1/logout", { timeout: true });
    requestHeaders();
    expect(await redirectOf(logout())).toBe("/login");
    expect(c.header()).toBe("");
  });
});

// ------------------------------------------------------------------------------------------------ attemptLogin limits
describe("attemptLogin rate-limit boundaries (§2.7)", () => {
  const db = () =>
    createClient(SUPA, "canary-anon-key", { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const tooMany = { ok: false, error: expect.stringMatching(/^Too many attempts, try again in \d+ min$/) };

  it("username: the 5th failure is still 'wrong', the 6th is blocked with retryAfter 600 s / 10 min", async () => {
    const name = uniq("ghost.");
    for (let i = 0; i < 5; i++) expect(await attemptLogin(db(), { username: name, password: "x", ip: freshIp() })).toEqual({ ok: false, error: MSG_WRONG });
    const r = await attemptLogin(db(), { username: name, password: "x", ip: freshIp() });
    expect(r).toEqual({ ok: false, error: "Too many attempts, try again in 10 min", retryAfter: 600 });
  });

  it("username key is case and whitespace insensitive", async () => {
    const name = uniq("ghost.");
    for (const v of [name, name.toUpperCase(), ` ${name}`, `${name} `, `\t${name.toUpperCase()}\n`]) await attemptLogin(db(), { username: v, password: "x", ip: freshIp() });
    expect(await attemptLogin(db(), { username: name, password: "x", ip: freshIp() })).toMatchObject(tooMany);
  });

  it("4 failures then a success: allowed, and the username count starts again from zero", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    for (let i = 0; i < 4; i++) await attemptLogin(db(), { username: name, password: "bad", ip: freshIp() });
    expect(await attemptLogin(db(), { username: name, password: "pw-good", ip: freshIp() })).toEqual({ ok: true });
    for (let i = 0; i < 5; i++) expect(await attemptLogin(db(), { username: name, password: "bad", ip: freshIp() })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db(), { username: name, password: "bad", ip: freshIp() })).toMatchObject(tooMany);
  });

  it("IP: the 20th failure is still 'wrong', the 21st blocks even a correct admin password; another IP is unaffected", async () => {
    const ip = freshIp();
    const name = uniq("asha.");
    addAdmin(name);
    for (let i = 0; i < 20; i++) expect(await attemptLogin(db(), { username: uniq("ghost."), password: "x", ip })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db(), { username: name, password: "pw-good", ip })).toMatchObject(tooMany);
    expect(await attemptLogin(db(), { username: name, password: "pw-good", ip: freshIp() })).toEqual({ ok: true });
  });

  it("an IP-blocked attempt does not consume the username's budget", async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) await attemptLogin(db(), { username: uniq("ghost."), password: "x", ip });
    const victim = uniq("ghost.");
    for (let i = 0; i < 10; i++) expect(await attemptLogin(db(), { username: victim, password: "x", ip })).toMatchObject(tooMany);
    for (let i = 0; i < 5; i++) expect(await attemptLogin(db(), { username: victim, password: "x", ip: freshIp() })).toEqual({ ok: false, error: MSG_WRONG });
  });

  it("a username-blocked attempt does not consume the IP's budget", async () => {
    const locked = uniq("ghost.");
    for (let i = 0; i < 5; i++) await attemptLogin(db(), { username: locked, password: "x", ip: freshIp() });
    const ip = freshIp();
    for (let i = 0; i < 10; i++) await attemptLogin(db(), { username: locked, password: "x", ip });
    for (let i = 0; i < 20; i++) expect(await attemptLogin(db(), { username: uniq("ghost."), password: "x", ip })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db(), { username: uniq("ghost."), password: "x", ip })).toMatchObject(tooMany);
  });

  it("GoTrue outages in between do not count: 4 failures, 3 outages, then the 5th failure is still 'wrong'", async () => {
    const name = uniq("asha.");
    addAdmin(name);
    const ip = freshIp();
    for (let i = 0; i < 4; i++) await attemptLogin(db(), { username: name, password: "bad", ip });
    for (const f of [{ timeout: true } as const, { status: 500 }, { status: 503 }]) {
      fake.failNext("/auth/v1/token", f);
      expect(await attemptLogin(db(), { username: name, password: "bad", ip })).toEqual({ ok: false, error: MSG_UNAVAILABLE });
    }
    expect(await attemptLogin(db(), { username: name, password: "bad", ip })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db(), { username: name, password: "pw-good", ip })).toMatchObject(tooMany);
  });

  it("concurrency: 12 parallel wrong guesses on one username → exactly 5 'wrong', 7 blocked", async () => {
    const name = uniq("ghost.");
    const rs = await Promise.all(Array.from({ length: 12 }, () => attemptLogin(db(), { username: name, password: "x", ip: freshIp() })));
    expect(rs.filter((r) => !r.ok && r.error === MSG_WRONG)).toHaveLength(5);
    expect(rs.filter((r) => !r.ok && r.error.startsWith("Too many"))).toHaveLength(7);
  });

  it("concurrency: 30 parallel guesses from one IP → exactly 20 reach GoTrue", async () => {
    const ip = freshIp();
    const rs = await Promise.all(Array.from({ length: 30 }, () => attemptLogin(db(), { username: uniq("ghost."), password: "x", ip })));
    expect(rs.filter((r) => !r.ok && r.error === MSG_WRONG)).toHaveLength(20);
    expect(fake.calls.filter((c) => c.path === "/auth/v1/token")).toHaveLength(20);
  });

  it("sliding window: blocked at 9:59 with '1 min', allowed again after 10 min", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-03T10:00:00Z").getTime();
    vi.setSystemTime(t0);
    const name = uniq("ghost.");
    for (let i = 0; i < 5; i++) await attemptLogin(db(), { username: name, password: "x", ip: freshIp() });
    vi.setSystemTime(t0 + 9 * 60_000 + 1_000);
    expect(await attemptLogin(db(), { username: name, password: "x", ip: freshIp() })).toEqual({ ok: false, error: "Too many attempts, try again in 1 min", retryAfter: 59 });
    vi.setSystemTime(t0 + 8 * 60_000);
    expect(await attemptLogin(db(), { username: name, password: "x", ip: freshIp() })).toMatchObject({ error: "Too many attempts, try again in 2 min", retryAfter: 120 });
    vi.setSystemTime(t0 + 10 * 60_000 + 1);
    expect(await attemptLogin(db(), { username: name, password: "x", ip: freshIp() })).toEqual({ ok: false, error: MSG_WRONG });
  });

  it("username length boundaries: 3 and 30 chars sign in, 2 and 31 are generic 'wrong' even with the right password", async () => {
    for (const u of ["abc", "a".repeat(30)]) {
      addAdmin(u);
      expect(await attemptLogin(db(), { username: u, password: "pw-good", ip: freshIp() })).toEqual({ ok: true });
    }
    for (const u of ["ab", "b".repeat(31)]) {
      addAdmin(u);
      expect(await attemptLogin(db(), { username: u, password: "pw-good", ip: freshIp() })).toEqual({ ok: false, error: MSG_WRONG });
    }
  });

  it("password length boundaries: 128 chars signs in, 129 is never sent to GoTrue", async () => {
    const a = uniq("asha.");
    addAdmin(a, { password: "p".repeat(128) });
    expect(await attemptLogin(db(), { username: a, password: "p".repeat(128), ip: freshIp() })).toEqual({ ok: true });
    const b = uniq("asha.");
    addAdmin(b, { password: "p".repeat(129) });
    expect(await attemptLogin(db(), { username: b, password: "p".repeat(129), ip: freshIp() })).toEqual({ ok: false, error: MSG_WRONG });
    expect(JSON.stringify(fake.calls.at(-1)?.body)).not.toContain("p".repeat(129));
  });

  it("a banned (deactivated) admin with the right password gets the refusal, not 'wrong'", async () => {
    const name = uniq("asha.");
    const u = addAdmin(name);
    u.banned = true;
    expect(await attemptLogin(db(), { username: name, password: "pw-good", ip: freshIp() })).toEqual({ ok: false, error: MSG_REFUSED });
  });
});
