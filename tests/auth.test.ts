// T1.5b: login service, safeNext, role and profile checks, rate limits, against the fake Supabase.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: () => ({ PUBLIC_ORIGIN: "https://admin.example" }) }));

const { ALLOWED_NEXT, MSG_REFUSED, MSG_UNAVAILABLE, MSG_WRONG, assertSameOrigin, attemptLogin, safeNext } = await import("@/lib/auth");
const { headers } = await import("next/headers");

let n = 0;
const uniq = (p: string) => `${p}${++n}`;

function setup() {
  const fake = createFake({ anonKey: "k" });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const signOut = vi.spyOn(db.auth, "signOut");
  return { fake, db, signOut };
}

function account(fake: Fake, username: string, opts: { active?: boolean; role?: string } = {}) {
  const u = fake.addUser({ email: `${username}@users.field-assist.internal`, password: "pw-good", role: opts.role ?? "admin" });
  (fake.state.tables.profiles ??= []).push({ id: u.id, username, full_name: "Ravi K", role: opts.role ?? "admin", active: opts.active ?? true });
  return u;
}

const login = (db: SupabaseClient, username: string, password: string, ip = uniq("10.0.0.")) =>
  attemptLogin(db, { username, password, ip });

describe("safeNext", () => {
  it.each(["https://evil.com", "//evil.com", "/\\evil.com", "javascript:alert(1)", "/employees?x=1", "", "/Employees", "/employees/", undefined, null, 5])(
    "falls back to / for %s",
    (v) => expect(safeNext(v)).toBe("/"),
  );
  it.each([...ALLOWED_NEXT])("keeps %s", (v) => expect(safeNext(v)).toBe(v));
  it("allows exactly the admin set", () => expect([...ALLOWED_NEXT].sort()).toEqual(["/", "/analytics", "/employees", "/reports", "/routes", "/visits"]));
});

describe("attemptLogin", () => {
  it("signs in an active admin", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    expect(await login(db, name.toUpperCase(), "pw-good")).toEqual({ ok: true });
    expect((await db.auth.getSession()).data.session).not.toBeNull();
  });

  it("gives the same result for a wrong password and an unknown username, and never looks the user up first", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    const wrong = await login(db, name, "nope");
    const unknown = await login(db, uniq("ghost."), "nope");
    expect(wrong).toEqual({ ok: false, error: MSG_WRONG });
    expect(unknown).toEqual(wrong);
    expect(fake.calls.filter((c) => c.path.includes("profiles"))).toEqual([]);
    expect(fake.calls.every((c) => c.path.startsWith("/auth/v1/token"))).toBe(true);
  });

  it.each(["", "ab", "has space", "ünïcode", "a".repeat(200), "x".repeat(31)])("malformed username %j gets the generic error after a GoTrue call", async (name) => {
    const { db, fake } = setup();
    expect(await login(db, name, "pw")).toEqual({ ok: false, error: MSG_WRONG });
    expect(fake.calls).toHaveLength(1);
    expect(JSON.stringify(fake.calls[0]?.body)).not.toContain(name || "@@");
  });

  it("rejects an empty or 129-char password with the generic error", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    expect(await login(db, name, "")).toEqual({ ok: false, error: MSG_WRONG });
    expect(await login(db, name, "p".repeat(129))).toEqual({ ok: false, error: MSG_WRONG });
  });

  it("refuses an officer (signed out, no session left)", async () => {
    const { fake, db, signOut } = setup();
    const name = uniq("fieldguy.");
    account(fake, name, { role: "officer" });
    expect(await login(db, name, "pw-good")).toEqual({ ok: false, error: MSG_REFUSED });
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
    expect((await db.auth.getSession()).data.session).toBeNull();
  });

  it("refuses an inactive admin, and one whose JWT has no app_metadata role", async () => {
    const { fake, db, signOut } = setup();
    const a = uniq("adm.");
    account(fake, a, { active: false });
    expect(await login(db, a, "pw-good")).toEqual({ ok: false, error: MSG_REFUSED });
    const b = uniq("adm.");
    fake.addUser({ email: `${b}@users.field-assist.internal`, password: "pw-good" });
    expect(await login(db, b, "pw-good")).toEqual({ ok: false, error: MSG_REFUSED });
    expect(signOut).toHaveBeenCalledTimes(2);
    expect((await db.auth.getSession()).data.session).toBeNull();
  });

  it("refuses an admin without a profile row", async () => {
    const { fake, db } = setup();
    const name = uniq("adm.");
    fake.addUser({ email: `${name}@users.field-assist.internal`, password: "pw-good", role: "admin" });
    expect(await login(db, name, "pw-good")).toEqual({ ok: false, error: MSG_REFUSED });
  });

  it("shows a friendly message on a GoTrue timeout, with no detail, and does not count it", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    const ip = uniq("10.1.0.");
    for (let i = 0; i < 7; i++) {
      fake.failNext("/auth/v1/token", { timeout: true });
      expect(await login(db, name, "pw-good", ip)).toEqual({ ok: false, error: MSG_UNAVAILABLE });
    }
    expect(await login(db, name, "pw-good", ip)).toEqual({ ok: true });
  });

  it("shows the same message on a GoTrue 503", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    fake.failNext("/auth/v1/token", { status: 503 });
    expect(await login(db, name, "pw-good")).toEqual({ ok: false, error: MSG_UNAVAILABLE });
  });

  it("fails closed when the profile query fails", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    fake.failNext("/rest/v1/profiles", { status: 500 });
    expect(await login(db, name, "pw-good")).toEqual({ ok: false, error: MSG_UNAVAILABLE });
    expect((await db.auth.getSession()).data.session).toBeNull();
  });

  it("never puts the password in the result", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    const r = await login(db, name, "Sup3r-secret-pw");
    expect(JSON.stringify(r)).not.toContain("Sup3r-secret-pw");
  });
});

describe("login rate limits", () => {
  it("blocks the 6th attempt per username, even for a non-existent one, with minutes to wait", async () => {
    const { db } = setup();
    const name = uniq("ghost.");
    const ip = uniq("10.2.0.");
    for (let i = 0; i < 5; i++) expect(await login(db, name, "x", ip)).toEqual({ ok: false, error: MSG_WRONG });
    const r = await login(db, name, "x", ip);
    expect(r).toMatchObject({ ok: false, error: "Too many attempts, try again in 10 min" });
    expect((r as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
  });

  it("blocks the correct password while locked", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    const ip = uniq("10.3.0.");
    for (let i = 0; i < 5; i++) await login(db, name, "bad", ip);
    expect(await login(db, name, "pw-good", ip)).toMatchObject({ ok: false, error: expect.stringContaining("Too many attempts") });
    expect(await login(db, name, "pw-good", uniq("10.3.0."))).toEqual({ ok: true }); // another IP is not locked out
  });

  it("blocks the 21st failure per IP across usernames", async () => {
    const { db } = setup();
    const ip = uniq("10.4.0.");
    for (let i = 0; i < 20; i++) expect(await login(db, uniq("ghost."), "x", ip)).toEqual({ ok: false, error: MSG_WRONG });
    expect(await login(db, uniq("ghost."), "x", ip)).toMatchObject({ ok: false, error: expect.stringContaining("Too many attempts") });
  });

  it("a success resets the username count and does not count against the IP", async () => {
    const { fake, db } = setup();
    const name = uniq("asha.");
    account(fake, name);
    const ip = uniq("10.5.0.");
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) expect(await login(db, name, "bad", ip)).toEqual({ ok: false, error: MSG_WRONG });
      expect(await login(db, name, "pw-good", ip)).toEqual({ ok: true });
    }
    // 12 failures on the IP so far; 8 more are allowed, the 9th is blocked.
    for (let i = 0; i < 8; i++) expect(await login(db, uniq("ghost."), "x", ip)).toEqual({ ok: false, error: MSG_WRONG });
    expect(await login(db, uniq("ghost."), "x", ip)).toMatchObject({ error: expect.stringContaining("Too many attempts") });
  });
});

describe("assertSameOrigin", () => {
  const call = (h: Record<string, string | undefined>) => {
    vi.mocked(headers).mockResolvedValue(new Headers(h as Record<string, string>) as never);
    return assertSameOrigin();
  };
  it("accepts PUBLIC_ORIGIN", async () => {
    await expect(call({ origin: "https://admin.example" })).resolves.toBeUndefined();
  });
  it.each([{}, { origin: "null" }, { origin: "https://evil.example" }, { origin: "https://admin.example", "sec-fetch-site": "cross-site" }])(
    "rejects %j",
    async (h) => {
      await expect(call(h)).rejects.toThrow("forbidden_origin");
    },
  );
});

describe("middleware: anonymous Server Action POSTs", () => {
  async function run(path: string, headers: Record<string, string>) {
    vi.resetModules();
    vi.doMock("@/lib/env", () => ({
      env: () => ({ PUBLIC_ORIGIN: "https://admin.example", SUPABASE_URL: "http://127.0.0.1:54329", SUPABASE_ANON_KEY: "k" }),
      supabaseOrigin: () => "http://127.0.0.1:54329",
    }));
    vi.doMock("@/lib/supabase/server", () => vi.importActual("@/lib/supabase/server"));
    const { middleware } = await import("@/middleware");
    const { NextRequest } = await import("next/server");
    return middleware(new NextRequest(`https://admin.example${path}`, { method: "POST", headers }));
  }

  it("passes through with the CSP when the request carries next-action", async () => {
    const res = await run("/employees", { "next-action": "abc123" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("still redirects a plain anonymous POST to /login, and /api stays 401", async () => {
    const res = await run("/employees", {});
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://admin.example/login?next=%2Femployees");
    expect((await run("/api/x", { "next-action": "abc123" })).status).toBe(401);
  });
});
