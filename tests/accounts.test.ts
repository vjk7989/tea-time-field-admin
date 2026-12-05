// T1.6: officer accounts (create, deactivate, reactivate, reset) against the fake Supabase.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn(), assertSameOrigin: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ adminAuth: vi.fn() }));

const actions = await import("@/app/(admin)/employees/account-actions");
const { requireAdmin, assertSameOrigin } = await import("@/lib/auth");
const { createSupabase } = await import("@/lib/supabase/server");
const { adminAuth } = await import("@/lib/supabase/admin");

const URL_ = "http://127.0.0.1:54329";
const ADMIN_PW = "admin-pass-1234";
const opts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const ADMIN_PATH = "/auth/v1/admin/users";

let fake: Fake;
let admin: { id: string; username: string; fullName: string };
let n = 0;

beforeEach(() => {
  fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: "boss@users.field-assist.internal", password: ADMIN_PW, role: "admin" });
  fake.state.tables.profiles = [{ id: u.id, username: "boss", full_name: "Boss", role: "admin", hq: null, active: true }];
  admin = { id: u.id, username: "boss", fullName: "Boss" };
  const asAdmin = createClient(URL_, "k", { ...opts, global: { fetch: fake.fetch, headers: { Authorization: `Bearer ${fake.tokenFor(u)}` } } });
  const service = createClient(URL_, fake.serviceKey, { ...opts, global: { fetch: fake.fetch } });
  vi.mocked(requireAdmin).mockReset().mockResolvedValue(admin);
  vi.mocked(assertSameOrigin).mockReset().mockResolvedValue(undefined);
  vi.mocked(createSupabase).mockReset().mockResolvedValue(asAdmin as SupabaseClient);
  vi.mocked(adminAuth).mockReset().mockReturnValue(service as SupabaseClient);
  fake.calls.length = 0;
  // Stand-in for set_officer_active (002).
  fake.rpc("set_officer_active", (args, { user }) => {
    if (user?.app_metadata.role !== "admin") throw new Error("not_admin");
    const row = fake.state.tables.profiles!.find((r) => r.id === args.p_id && r.role === "officer");
    if (!row) throw new Error("not_found");
    row.active = args.p_active === true;
  });
});

const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};
const uname = () => `off${++n}`;
const good = (o: Record<string, string> = {}) => form({ full_name: "Rahul Hegde", username: uname(), hq: "Bengaluru", password: "Field@2468xx", ...o });
const adminCalls = () => fake.calls.filter((c) => c.path.startsWith(ADMIN_PATH));
const profile = (id: string) => fake.state.tables.profiles!.find((r) => r.id === id)!;

function addAdmin() {
  const u = fake.addUser({ email: `adm${++n}@users.field-assist.internal`, password: "x", role: "admin" });
  fake.state.tables.profiles!.push({ id: u.id, username: `adm${n}`, full_name: "Other Admin", role: "admin", active: true });
  return u.id;
}

async function officer(active = true) {
  const name = uname();
  await actions.createOfficer(null, good({ username: name }));
  const u = fake.state.users.find((x) => x.email === `${name}@users.field-assist.internal`)!;
  profile(u.id).active = active;
  fake.calls.length = 0;
  return { id: u.id, name, user: u };
}

describe("createOfficer", () => {
  it("creates an officer: role only in app_metadata, email maps from the username, profile row exists", async () => {
    const r = await actions.createOfficer(null, good({ username: "  Rahul.H ", full_name: " Rahul Hegde " }));
    expect(r).toEqual({ ok: true, message: "Officer rahul.h created." });
    const u = fake.state.users.find((x) => x.email === "rahul.h@users.field-assist.internal")!;
    expect(u.app_metadata).toEqual({ role: "officer" });
    expect(u.user_metadata).toEqual({ username: "rahul.h", full_name: "Rahul Hegde", hq: "Bengaluru" });
    expect(u.user_metadata).not.toHaveProperty("role");
    expect(profile(u.id)).toMatchObject({ username: "rahul.h", role: "officer", active: true });
  });

  it("calls requireAdmin first and the origin check", async () => {
    await actions.createOfficer(null, good());
    expect(requireAdmin).toHaveBeenCalled();
    expect(assertSameOrigin).toHaveBeenCalled();
    expect(vi.mocked(requireAdmin).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(assertSameOrigin).mock.invocationCallOrder[0]!);
  });

  it("rejects a taken username, case-insensitively", async () => {
    await actions.createOfficer(null, good({ username: "dup.user" }));
    expect(await actions.createOfficer(null, good({ username: "DUP.user" }))).toEqual({ ok: false, error: "Username already taken" });
  });

  it("an admin username cannot be taken either", async () => {
    expect(await actions.createOfficer(null, good({ username: "BOSS" }))).toEqual({ ok: false, error: "Username already taken" });
  });

  it.each([
    ["73-character password", { password: "a".repeat(73) }],
    ["9-character password", { password: "a".repeat(9) }],
    ["empty password", { password: "" }],
    ["multibyte password over 72 bytes", { password: "é".repeat(40) }],
    ["whitespace-only name", { full_name: "   \t " }],
    ["81-character name", { full_name: "n".repeat(81) }],
    ["61-character hq", { hq: "h".repeat(61) }],
    ["2-character username", { username: "ab" }],
    ["31-character username", { username: "a".repeat(31) }],
    ["unicode username", { username: "rähul" }],
    ["200-character username", { username: "u".repeat(200) }],
    ["username with an at sign", { username: "a@b.c" }],
  ])("rejects a %s without calling GoTrue", async (_n, o) => {
    const r = await actions.createOfficer(null, good(o));
    expect(r?.ok).toBe(false);
    expect(adminCalls()).toHaveLength(0);
  });

  it("accepts 10 and 72 character passwords and an empty hq", async () => {
    expect((await actions.createOfficer(null, good({ password: "a".repeat(10), hq: "" })))?.ok).toBe(true);
    expect((await actions.createOfficer(null, good({ password: "a".repeat(72) })))?.ok).toBe(true);
  });

  it("ignores a role field in the form", async () => {
    await actions.createOfficer(null, good({ username: "sneaky.one", role: "admin" }));
    expect(fake.state.users.find((x) => x.email.startsWith("sneaky.one"))!.app_metadata).toEqual({ role: "officer" });
  });

  it.each([422, 500])("a GoTrue %i gives a generic error with no detail", async (status) => {
    fake.failNext(ADMIN_PATH, { status });
    const r = await actions.createOfficer(null, good());
    expect(r).toEqual({ ok: false, error: "Something went wrong. Please try again." });
  });

  it("a GoTrue timeout gives a generic error", async () => {
    fake.failNext(ADMIN_PATH, { timeout: true });
    expect((await actions.createOfficer(null, good()))?.ok).toBe(false);
  });

  it("a double submit creates one account", async () => {
    const fd = good({ username: "twice.sub" });
    const rs = await Promise.all([actions.createOfficer(null, fd), actions.createOfficer(null, fd)]);
    expect(rs.filter((r) => r?.ok)).toHaveLength(1);
    expect(fake.state.users.filter((x) => x.email.startsWith("twice.sub"))).toHaveLength(1);
  });

  it("is limited to 10 a minute per admin", async () => {
    const rs = [];
    for (let i = 0; i < 11; i++) rs.push(await actions.createOfficer(null, good()));
    expect(rs.slice(0, 10).every((r) => r?.ok)).toBe(true);
    expect(rs[10]).toMatchObject({ ok: false });
  });

  it("an officer session (requireAdmin redirects) stops the action before any call", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(actions.createOfficer(null, good())).rejects.toThrow("NEXT_REDIRECT");
    await expect(actions.setOfficerActive("x", false)).rejects.toThrow("NEXT_REDIRECT");
    await expect(actions.resetPassword("x", good())).rejects.toThrow("NEXT_REDIRECT");
    expect(fake.calls).toHaveLength(0);
  });

  it("a failed origin check stops the action", async () => {
    vi.mocked(assertSameOrigin).mockRejectedValue(new Error("forbidden_origin"));
    await expect(actions.createOfficer(null, good())).rejects.toThrow("forbidden_origin");
    expect(adminCalls()).toHaveLength(0);
  });

  it("never logs or echoes the password", async () => {
    const pw = "Sup3r-secret-pw-ZZ";
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c) => (out.push(String(c)), true));
    try {
      const rs = [await actions.createOfficer(null, good({ password: pw })), await actions.createOfficer(null, good({ password: pw.slice(0, 5) }))];
      const o = await officer();
      rs.push(await actions.resetPassword(o.id, form({ password: pw })));
      expect(JSON.stringify(rs)).not.toContain(pw);
      expect(out.join("")).not.toContain(pw);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("setOfficerActive", () => {
  it("deactivates: profile inactive, user banned, sign-in refused", async () => {
    const o = await officer();
    expect(await actions.setOfficerActive(o.id, false)).toMatchObject({ ok: true });
    expect(profile(o.id).active).toBe(false);
    expect(o.user.banned).toBe(true);
    const anon = createClient(URL_, "k", { ...opts, global: { fetch: fake.fetch } });
    const { error } = await anon.auth.signInWithPassword({ email: o.user.email, password: "Field@2468xx" });
    expect(error?.code).toBe("user_banned");
  });

  it("an existing session cannot refresh after deactivation", async () => {
    const o = await officer();
    const c = createClient(URL_, "k", { ...opts, global: { fetch: fake.fetch } });
    const { data } = await c.auth.signInWithPassword({ email: o.user.email, password: "Field@2468xx" });
    await actions.setOfficerActive(o.id, false);
    const r = await c.auth.refreshSession({ refresh_token: data.session!.refresh_token });
    expect(r.error).toBeTruthy();
  });

  it("sends the ban duration, then none on reactivate", async () => {
    const o = await officer();
    await actions.setOfficerActive(o.id, false);
    expect(adminCalls().at(-1)!.body).toEqual({ ban_duration: "876000h" });
    expect(await actions.setOfficerActive(o.id, true)).toMatchObject({ ok: true });
    expect(adminCalls().at(-1)!.body).toEqual({ ban_duration: "none" });
    expect(profile(o.id).active).toBe(true);
    expect(o.user.banned).toBe(false);
  });

  it("uses the RPC before the ban", async () => {
    const o = await officer();
    await actions.setOfficerActive(o.id, false);
    const order = fake.calls.map((c) => (c.path.includes("rpc/") ? "rpc" : c.path.startsWith(ADMIN_PATH) && c.method === "PUT" ? "ban" : "other"));
    expect(order.filter((x) => x !== "other")).toEqual(["rpc", "ban"]);
  });

  it("compensates with the opposite RPC when the ban fails, then shows an error", async () => {
    const o = await officer();
    fake.failNext(`${ADMIN_PATH}/${o.id}`, { status: 500 });
    const r = await actions.setOfficerActive(o.id, false);
    expect(r).toEqual({ ok: false, error: "Something went wrong. Please try again." });
    expect(profile(o.id).active).toBe(true);
    const rpcs = fake.calls.filter((c) => c.path.includes("rpc/set_officer_active")).map((c) => (c.body as { p_active: boolean }).p_active);
    expect(rpcs).toEqual([false, true]);
  });

  it("compensates a failed unban too", async () => {
    const o = await officer(false);
    fake.failNext(`${ADMIN_PATH}/${o.id}`, { timeout: true });
    expect(await actions.setOfficerActive(o.id, true)).toMatchObject({ ok: false });
    expect(profile(o.id).active).toBe(false);
  });

  it.each([
    ["a non-UUID", () => "not-a-uuid"],
    ["an unknown UUID", () => "11111111-1111-4111-8111-111111111111"],
    ["an admin id", () => addAdmin()],
    ["the caller's own id", () => admin.id],
    ["an empty id", () => ""],
  ])("%s is Not found and makes no admin API call", async (_n, id) => {
    const target = id();
    fake.calls.length = 0;
    for (const active of [true, false]) {
      expect(await actions.setOfficerActive(target, active)).toEqual({ ok: false, error: "Not found" });
    }
    expect(adminCalls()).toHaveLength(0);
    expect(fake.calls.filter((c) => c.path.includes("rpc/"))).toHaveLength(0);
  });
});

describe("resetPassword", () => {
  it("sets the new password; the old one stops working", async () => {
    const o = await officer();
    expect(await actions.resetPassword(o.id, form({ password: "Brand-new-pw-1" }))).toEqual({ ok: true, message: "Password updated." });
    const c = createClient(URL_, "k", { ...opts, global: { fetch: fake.fetch } });
    expect((await c.auth.signInWithPassword({ email: o.user.email, password: "Brand-new-pw-1" })).error).toBeNull();
    expect((await c.auth.signInWithPassword({ email: o.user.email, password: "Field@2468xx" })).error).toBeTruthy();
  });

  it.each(["a".repeat(73), "a".repeat(9), ""])("rejects password %j without an admin call", async (pw) => {
    const o = await officer();
    expect(await actions.resetPassword(o.id, form({ password: pw }))).toMatchObject({ ok: false });
    expect(adminCalls()).toHaveLength(0);
  });

  it.each(["nope", "11111111-1111-4111-8111-111111111111"])("%s is Not found", async (id) => {
    expect(await actions.resetPassword(id, form({ password: "Brand-new-pw-1" }))).toEqual({ ok: false, error: "Not found" });
    expect(adminCalls()).toHaveLength(0);
  });

  it("refuses the admin's own id and another admin", async () => {
    for (const id of [admin.id, addAdmin()]) expect(await actions.resetPassword(id, form({ password: "Brand-new-pw-1" }))).toEqual({ ok: false, error: "Not found" });
    expect(adminCalls()).toHaveLength(0);
  });

  it("a GoTrue 500 gives a generic error", async () => {
    const o = await officer();
    fake.failNext(`${ADMIN_PATH}/${o.id}`, { status: 500 });
    expect(await actions.resetPassword(o.id, form({ password: "Brand-new-pw-1" }))).toEqual({ ok: false, error: "Something went wrong. Please try again." });
  });

  it("retries the unban once, then tells the admin to use Reactivate", async () => {
    const o = await officer();
    const svc = adminAuth();
    const real = svc.auth.admin.updateUserById.bind(svc.auth.admin);
    let unbans = 0;
    vi.spyOn(svc.auth.admin, "updateUserById").mockImplementation(async (id, attrs) => {
      if (attrs.ban_duration === "none") {
        unbans++;
        return { data: { user: null }, error: new Error("boom") } as never;
      }
      return real(id, attrs);
    });
    expect(await actions.resetPassword(o.id, form({ password: "Brand-new-pw-1" }))).toEqual({
      ok: false,
      error: "Password changed, but the account could not be re-enabled. Use Reactivate.",
    });
    expect(unbans).toBe(2);
  });
});

describe("service-role containment (grep)", () => {
  const root = path.resolve(__dirname, "..");
  // App source only: playwright.config.ts legitimately sets the variable for the e2e server.
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      if (["node_modules", ".next", "test-results", ".git", "tests", "e2e"].includes(f)) return [];
      const p = path.join(dir, f);
      return statSync(p).isDirectory() ? files(p) : /\.(tsx?|mjs)$/.test(f) ? [p] : [];
    });
  const rel = (p: string) => path.relative(root, p).replaceAll("\\", "/");

  it("SUPABASE_SERVICE_ROLE_KEY appears only in lib/env.ts and lib/supabase/admin.ts", () => {
    const hits = [...files(path.join(root, "app")), ...files(path.join(root, "lib")), ...files(path.join(root, "components")), path.join(root, "middleware.ts"), path.join(root, "instrumentation.ts")].filter((f) => readFileSync(f, "utf8").includes("SUPABASE_SERVICE_ROLE_KEY")).map(rel).sort();
    expect(hits).toEqual(["lib/env.ts", "lib/supabase/admin.ts"]);
  });

  it("only account-actions.ts imports lib/supabase/admin", () => {
    const hits = [...files(path.join(root, "app")), ...files(path.join(root, "lib")), ...files(path.join(root, "components")), path.join(root, "middleware.ts"), path.join(root, "instrumentation.ts")].filter((f) => /lib\/supabase\/admin["']/.test(readFileSync(f, "utf8"))).map(rel);
    expect(hits).toEqual(["app/(admin)/employees/account-actions.ts"]);
  });

  it("every exported action calls requireAdmin first", () => {
    const src = readFileSync(path.join(root, "app/(admin)/employees/account-actions.ts"), "utf8");
    for (const m of src.matchAll(/export async function (\w+)[^{]*\{\n\s*(const admin = await requireAdmin\(\);)?/g)) expect(m[2], m[1]).toBeTruthy();
  });
});
