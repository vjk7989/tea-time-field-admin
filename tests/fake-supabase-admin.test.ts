// Security-relevant behaviour of the admin fake Supabase (T1.11; §2.2, §2.10, §2.13).
// The admin app's account actions and signed-URL views are only as trustworthy as these checks.
import { createClient } from "@supabase/supabase-js";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createFake, FAKE_ANON_KEY, FAKE_SERVICE_KEY, ownerPolicy } from "./fake-supabase/handler.ts";
import { startServer } from "./fake-supabase/server.ts";

const URL_ = "http://fake.local";

function setup(options?: Parameters<typeof createFake>[0]) {
  const fake = createFake(options);
  const opts = { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false } };
  const client = (key: string) => createClient(URL_, key, opts);
  /** A client that sends the anon apikey but a user's (or any) Bearer value. */
  const asBearer = (bearer: string) =>
    createClient(URL_, FAKE_ANON_KEY, { ...opts, global: { fetch: fake.fetch, headers: { Authorization: `Bearer ${bearer}` } } });
  return { fake, anon: client(FAKE_ANON_KEY), admin: client(FAKE_SERVICE_KEY), asBearer };
}

/** Raw request against the fake, bypassing supabase-js. */
function raw(fake: ReturnType<typeof createFake>, path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return fake.fetch(`${URL_}${path}`, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

function people(fake: ReturnType<typeof createFake>) {
  const adminUser = fake.addUser({ email: "boss@x.test", password: "pw", role: "admin" });
  const officer = fake.addUser({ email: "o1@x.test", password: "pw", role: "officer" });
  const officer2 = fake.addUser({ email: "o2@x.test", password: "pw", role: "officer" });
  return { adminUser, officer, officer2 };
}

// ---- GoTrue admin: only the service key ---------------------------------------------------------
describe("admin fake: GoTrue admin endpoints accept only the service key", () => {
  type Who = "anon key" | "admin user JWT" | "officer JWT" | "forged service_role JWT";
  const bearerFor = (who: Who, fake: ReturnType<typeof createFake>) => {
    const { adminUser, officer } = people(fake);
    if (who === "anon key") return FAKE_ANON_KEY;
    if (who === "admin user JWT") return fake.tokenFor(adminUser);
    if (who === "officer JWT") return fake.tokenFor(officer);
    // A JWT anyone could mint: payload role=service_role, no real signature.
    return fake.tokenFor(officer, { role: "service_role" });
  };
  const whos: Who[] = ["anon key", "admin user JWT", "officer JWT", "forged service_role JWT"];

  it.each(whos)("createUser with %s as Bearer → 401/403 and no user created", async (who) => {
    const { fake, asBearer } = setup();
    const before = fake.state.users.length;
    const res = await asBearer(bearerFor(who, fake)).auth.admin.createUser({ email: "new@x.test", password: "pw" });
    expect([401, 403]).toContain(res.error?.status);
    expect(fake.state.users.length).toBe(before + 3); // only the three people() added
  });

  it.each(whos)("updateUserById (PUT) with %s as Bearer → 401/403 and the user is unchanged", async (who) => {
    const { fake, asBearer } = setup();
    const bearer = bearerFor(who, fake);
    const target = fake.state.users.find((u) => u.email === "o1@x.test")!;
    const res = await asBearer(bearer).auth.admin.updateUserById(target.id, {
      password: "hijacked",
      app_metadata: { role: "admin" },
      ban_duration: "876000h",
    });
    expect([401, 403]).toContain(res.error?.status);
    expect(target.password).toBe("pw");
    expect(target.app_metadata.role).toBe("officer");
    expect(target.banned).toBeFalsy();
  });

  it.each([
    ["missing Authorization", {}],
    ["empty Bearer", { authorization: "Bearer " }],
    ["garbage Bearer", { authorization: "Bearer garbage" }],
    ["non-Bearer scheme with the service key", { authorization: `Basic ${FAKE_SERVICE_KEY}` }],
    ["service key with a prefix", { authorization: `Bearer x${FAKE_SERVICE_KEY}` }],
    ["service key only in apikey", { apikey: FAKE_SERVICE_KEY }],
  ] as const)("POST /auth/v1/admin/users with %s → 401", async (_name, headers) => {
    const { fake } = setup();
    const res = await raw(fake, "/auth/v1/admin/users", {
      method: "POST",
      headers: { apikey: FAKE_ANON_KEY, ...headers },
      body: { email: "new@x.test", password: "pw" },
    });
    expect(res.status).toBe(401);
    expect(fake.state.users).toHaveLength(0);
  });

  it("PUT for an unknown user id with the service key → 404 user_not_found", async () => {
    const { admin } = setup();
    const res = await admin.auth.admin.updateUserById("00000000-0000-0000-0000-000000000000", { password: "x" });
    expect(res.error?.status).toBe(404);
    expect(res.error?.code).toBe("user_not_found");
  });
});

// ---- GoTrue admin: create, duplicate, ban --------------------------------------------------------
describe("admin fake: createUser, duplicate email and ban", () => {
  it("creates a user with app_metadata.role and user_metadata, and the JWT carries the role", async () => {
    const { anon, admin } = setup();
    const made = await admin.auth.admin.createUser({
      email: "ravi@users.field-assist.internal",
      password: "pw",
      email_confirm: true,
      app_metadata: { role: "officer" },
      user_metadata: { username: "ravi", full_name: "Ravi K", hq: "Kochi" },
    });
    expect(made.error).toBeNull();
    expect(made.data.user?.app_metadata).toMatchObject({ role: "officer" });
    expect(made.data.user?.user_metadata).toEqual({ username: "ravi", full_name: "Ravi K", hq: "Kochi" });
    const login = await anon.auth.signInWithPassword({ email: "ravi@users.field-assist.internal", password: "pw" });
    expect(login.error).toBeNull();
    const payload = JSON.parse(Buffer.from(login.data.session!.access_token.split(".")[1]!, "base64url").toString("utf8"));
    expect(payload.sub).toBe(made.data.user!.id);
    expect(payload.app_metadata.role).toBe("officer");
  });

  it("role in user_metadata never becomes app_metadata.role", async () => {
    const { admin } = setup();
    const made = await admin.auth.admin.createUser({ email: "x@x.test", password: "pw", user_metadata: { role: "admin" } });
    expect(made.error).toBeNull();
    expect(made.data.user?.app_metadata.role).toBeUndefined();
  });

  it("duplicate email → 422 email_exists (exact match)", async () => {
    const { fake, admin } = setup();
    await admin.auth.admin.createUser({ email: "e@x.test", password: "pw" });
    const dup = await admin.auth.admin.createUser({ email: "e@x.test", password: "pw2" });
    expect(dup.error?.status).toBe(422);
    expect(dup.error?.code).toBe("email_exists");
    expect(fake.state.users).toHaveLength(1);
  });

  it("duplicate email differing only in case → 422 email_exists", async () => {
    const { fake, admin } = setup();
    await admin.auth.admin.createUser({ email: "e@x.test", password: "pw" });
    const dup = await admin.auth.admin.createUser({ email: "E@X.TEST", password: "pw2" });
    expect(dup.error?.status).toBe(422);
    expect(dup.error?.code).toBe("email_exists");
    expect(fake.state.users).toHaveLength(1);
  });

  it("createUser with an empty or missing email is rejected and creates nothing", async () => {
    const { fake } = setup();
    for (const body of [{ email: "", password: "pw" }, { password: "pw" }]) {
      const res = await raw(fake, "/auth/v1/admin/users", {
        method: "POST",
        headers: { apikey: FAKE_ANON_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
        body,
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    expect(fake.state.users).toHaveLength(0);
  });

  it("ban → password grant 400 user_banned; unban (ban_duration none) restores sign-in", async () => {
    const { anon, admin } = setup();
    const made = await admin.auth.admin.createUser({ email: "b@x.test", password: "pw", app_metadata: { role: "officer" } });
    const id = made.data.user!.id;
    expect((await anon.auth.signInWithPassword({ email: "b@x.test", password: "pw" })).error).toBeNull();

    expect((await admin.auth.admin.updateUserById(id, { ban_duration: "876000h" })).error).toBeNull();
    const banned = await anon.auth.signInWithPassword({ email: "b@x.test", password: "pw" });
    expect(banned.error?.status).toBe(400);
    expect(banned.error?.code).toBe("user_banned");
    expect(banned.data.session).toBeNull();

    expect((await admin.auth.admin.updateUserById(id, { ban_duration: "none" })).error).toBeNull();
    const back = await anon.auth.signInWithPassword({ email: "b@x.test", password: "pw" });
    expect(back.error).toBeNull();
    expect(back.data.session?.access_token).toBeTruthy();
  });

  it("a banned user with a wrong password still gets invalid_credentials (no ban oracle)", async () => {
    const { anon, admin } = setup();
    const made = await admin.auth.admin.createUser({ email: "b@x.test", password: "pw" });
    await admin.auth.admin.updateUserById(made.data.user!.id, { ban_duration: "876000h" });
    const res = await anon.auth.signInWithPassword({ email: "b@x.test", password: "nope" });
    expect(res.error?.code).toBe("invalid_credentials");
  });

  it("a banned user's refresh token no longer yields a session", async () => {
    const { fake, anon, admin } = setup();
    const made = await admin.auth.admin.createUser({ email: "b@x.test", password: "pw" });
    const login = await anon.auth.signInWithPassword({ email: "b@x.test", password: "pw" });
    await admin.auth.admin.updateUserById(made.data.user!.id, { ban_duration: "876000h" });
    const res = await raw(fake, "/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      headers: { apikey: FAKE_ANON_KEY },
      body: { refresh_token: login.data.session!.refresh_token },
    });
    expect(res.status).toBe(400);
  });
});

// ---- Storage: signed URLs -------------------------------------------------------------------------
describe("admin fake: signed URL expiry is limited to 1..600 s", () => {
  const put = (fake: ReturnType<typeof createFake>, key: string) => {
    fake.state.storage[key] = { contentType: "image/jpeg", size: 1, data: "AA==" };
  };

  it.each([
    [1, true],
    [600, true],
    [0, false],
    [-1, false],
    [601, false],
    [1.5, false],
    [599.9, false],
    [Number.MAX_SAFE_INTEGER, false],
    [1e21, false],
    [Number.NaN, false],
    [Number.POSITIVE_INFINITY, false],
  ])("createSignedUrls(expiresIn=%s) allowed=%s", async (expiresIn, allowed) => {
    const { fake, admin } = setup();
    put(fake, "visit-photos/u1/a.jpg");
    const res = await admin.storage.from("visit-photos").createSignedUrls(["u1/a.jpg"], expiresIn);
    if (allowed) {
      expect(res.error).toBeNull();
      expect(res.data?.[0]?.signedUrl).toMatch(/^http:\/\/fake\.local\/storage\/v1\/object\/sign\/visit-photos\/u1\/a\.jpg\?token=/);
    } else {
      expect(res.error).toBeTruthy();
      expect(res.data).toBeNull();
    }
  });

  it.each([
    [600, true],
    [0, false],
    [601, false],
    [2.5, false],
  ])("createSignedUrl (single) expiresIn=%s allowed=%s", async (expiresIn, allowed) => {
    const { fake, admin } = setup();
    put(fake, "visit-photos/u1/a.jpg");
    const res = await admin.storage.from("visit-photos").createSignedUrl("u1/a.jpg", expiresIn);
    expect(res.error === null).toBe(allowed);
  });

  it("raw expiresIn as a string, null or missing is rejected", async () => {
    const { fake } = setup();
    put(fake, "visit-photos/u1/a.jpg");
    for (const expiresIn of ["600abc", null, undefined, "", "1e3"]) {
      const res = await raw(fake, "/storage/v1/object/sign/visit-photos", {
        method: "POST",
        headers: { apikey: FAKE_ANON_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
        body: { paths: ["u1/a.jpg"], expiresIn },
      });
      expect(res.status, `expiresIn=${String(expiresIn)}`).toBe(400);
    }
  });

  it("a returned https URL keeps the https origin (AC 3 shape)", async () => {
    const fake = createFake();
    put(fake, "visit-photos/u1/a.jpg");
    const admin = createClient("https://proj.supabase.co", FAKE_SERVICE_KEY, { global: { fetch: fake.fetch }, auth: { persistSession: false } });
    const res = await admin.storage.from("visit-photos").createSignedUrls(["u1/a.jpg"], 600);
    expect(res.data?.[0]?.signedUrl).toMatch(/^https:\/\/proj\.supabase\.co\/storage\/v1\/object\/sign\/visit-photos\/u1\/a\.jpg\?token=fake-/);
  });
});

describe("admin fake: batch signing and path handling", () => {
  const put = (fake: ReturnType<typeof createFake>, key: string) => {
    fake.state.storage[key] = { contentType: "image/jpeg", size: 1, data: "AA==" };
  };

  it("a missing object gives a per-path error, keeps order, and never throws", async () => {
    const { fake, admin } = setup();
    put(fake, "visit-photos/u1/a.jpg");
    put(fake, "visit-photos/u1/c.jpg");
    const res = await admin.storage.from("visit-photos").createSignedUrls(["u1/a.jpg", "u1/missing.jpg", "u1/c.jpg"], 600);
    expect(res.error).toBeNull();
    expect(res.data?.map((d) => d.path)).toEqual(["u1/a.jpg", "u1/missing.jpg", "u1/c.jpg"]);
    expect(res.data?.[0]?.signedUrl).toContain("/u1/a.jpg?token=");
    expect(res.data?.[1]?.error).toBeTruthy();
    expect(res.data?.[1]?.signedUrl).toBeNull();
    expect(res.data?.[2]?.signedUrl).toContain("/u1/c.jpg?token=");
  });

  it("all-missing and empty batches return arrays, not errors", async () => {
    const { admin } = setup();
    const missing = await admin.storage.from("visit-photos").createSignedUrls(["u1/x.jpg", "u1/y.jpg"], 600);
    expect(missing.error).toBeNull();
    expect(missing.data?.every((d) => d.error && d.signedUrl === null)).toBe(true);
    const none = await admin.storage.from("visit-photos").createSignedUrls([], 600);
    expect(none.error).toBeNull();
    expect(none.data).toEqual([]);
  });

  it("an object in another bucket with the same path is not signed", async () => {
    const { fake, admin } = setup();
    put(fake, "checkin-selfies/u1/a.jpg");
    const res = await admin.storage.from("visit-photos").createSignedUrls(["u1/a.jpg"], 600);
    expect(res.data?.[0]?.signedUrl).toBeNull();
    expect(res.data?.[0]?.error).toBeTruthy();
  });

  it("spaces and unicode are percent-encoded in the signed URL and decode back to the key", async () => {
    const { fake, admin } = setup();
    const name = "u1/2026-12-02/my photo é 東.jpg";
    put(fake, `visit-photos/${name}`);
    const batch = await admin.storage.from("visit-photos").createSignedUrls([name], 600);
    const url = batch.data?.[0]?.signedUrl ?? "";
    expect(url).not.toMatch(/\s/);
    expect(url).not.toMatch(/[^\x21-\x7e]/);
    expect(url).toContain("my%20photo%20%C3%A9%20%E6%9D%B1.jpg?token=");
    expect(decodeURIComponent(new URL(url).pathname)).toBe(`/storage/v1/object/sign/visit-photos/${name}`);
    const single = await admin.storage.from("visit-photos").createSignedUrl(name, 600);
    expect(single.error).toBeNull();
    expect(single.data?.signedUrl).toContain("my%20photo%20%C3%A9%20%E6%9D%B1.jpg?token=");
  });

  it("a '..' path in a batch never signs the object it would resolve to", async () => {
    const { fake, admin } = setup();
    put(fake, "visit-photos/u2/secret.jpg");
    put(fake, "checkin-selfies/u2/selfie.jpg");
    const res = await admin.storage.from("visit-photos").createSignedUrls(["u1/../u2/secret.jpg", "../checkin-selfies/u2/selfie.jpg"], 600);
    expect(res.error).toBeNull();
    for (const d of res.data ?? []) {
      expect(d.signedUrl).toBeNull();
      expect(d.error).toBeTruthy();
    }
  });

  it("an encoded '..' segment (..%2F) in a single sign request is refused", async () => {
    const { fake } = setup();
    put(fake, "visit-photos/u2/secret.jpg");
    const res = await raw(fake, "/storage/v1/object/sign/visit-photos/u1/..%2Fu2/secret.jpg", {
      method: "POST",
      headers: { apikey: FAKE_ANON_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
      body: { expiresIn: 600 },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await res.json())).not.toContain("signedURL\":\"/");
  });

  it("a malformed percent sequence in the object path returns a 4xx, never throws", async () => {
    const { fake } = setup();
    const p = raw(fake, "/storage/v1/object/sign/visit-photos/u1/100%.jpg", {
      method: "POST",
      headers: { apikey: FAKE_ANON_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
      body: { expiresIn: 600 },
    });
    await expect(p).resolves.toBeInstanceOf(Response);
    const res = await p;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

// ---- PostgREST: RLS emulation and filter literals ---------------------------------------------------
describe("admin fake: RLS emulation on officer-owned rows", () => {
  function withVisits() {
    const s = setup({ policies: { visits: ownerPolicy("officer_id") } });
    const p = people(s.fake);
    s.fake.state.tables.visits = [
      { id: "v1", officer_id: p.officer.id, outcome: "converted" },
      { id: "v2", officer_id: p.officer.id, outcome: "not_converted" },
      { id: "v3", officer_id: p.officer2.id, outcome: "converted" },
    ];
    return { ...s, ...p };
  }

  it("an admin JWT sees every officer's rows", async () => {
    const { fake, asBearer, adminUser } = withVisits();
    const res = await asBearer(fake.tokenFor(adminUser)).from("visits").select("id").order("id");
    expect(res.error).toBeNull();
    expect(res.data?.map((r) => r.id)).toEqual(["v1", "v2", "v3"]);
  });

  it("an officer JWT sees only its own rows", async () => {
    const { fake, asBearer, officer } = withVisits();
    const res = await asBearer(fake.tokenFor(officer)).from("visits").select("id").order("id");
    expect(res.error).toBeNull();
    expect(res.data?.map((r) => r.id)).toEqual(["v1", "v2"]);
  });

  it("an officer cannot widen its view with a filter on another officer's id", async () => {
    const { fake, asBearer, officer, officer2 } = withVisits();
    const res = await asBearer(fake.tokenFor(officer)).from("visits").select("id").eq("officer_id", officer2.id);
    expect(res.error).toBeNull();
    expect(res.data).toEqual([]);
  });

  it("the service key bypasses policies (reads every row and inserts a row for any officer)", async () => {
    const { fake, admin, officer2 } = withVisits();
    const res = await admin.from("visits").select("id");
    expect(res.data).toHaveLength(3);
    const ins = await admin.from("visits").insert({ id: "v9", officer_id: officer2.id, outcome: "converted" });
    expect(ins.error).toBeNull();
    expect(fake.state.tables.visits).toHaveLength(4);
  });

  it("an officer inserting a row owned by another officer → 403 42501 and nothing is stored", async () => {
    const { fake, asBearer, officer, officer2 } = withVisits();
    const db = asBearer(fake.tokenFor(officer));
    const res = await db.from("visits").insert({ id: "v9", officer_id: officer2.id, outcome: "converted" });
    expect(res.status).toBe(403);
    expect(res.error?.code).toBe("42501");
    // A batch with one own and one foreign row is refused as a whole.
    const mixed = await db.from("visits").insert([
      { id: "v10", officer_id: officer.id, outcome: "converted" },
      { id: "v11", officer_id: officer2.id, outcome: "converted" },
    ]);
    expect(mixed.error?.code).toBe("42501");
    expect(fake.state.tables.visits?.map((r) => r.id)).toEqual(["v1", "v2", "v3"]);
  });

  it("an officer inserting its own row succeeds", async () => {
    const { fake, asBearer, officer } = withVisits();
    const res = await asBearer(fake.tokenFor(officer)).from("visits").insert({ id: "v9", officer_id: officer.id, outcome: "converted" });
    expect(res.error).toBeNull();
    expect(fake.state.tables.visits).toHaveLength(4);
  });

  it("an officer cannot update or delete another officer's rows", async () => {
    const { fake, asBearer, officer, officer2 } = withVisits();
    const db = asBearer(fake.tokenFor(officer));
    await db.from("visits").update({ outcome: "not_converted" }).eq("officer_id", officer2.id);
    await db.from("visits").delete().eq("id", "v3");
    expect(fake.state.tables.visits?.find((r) => r.id === "v3")).toMatchObject({ officer_id: officer2.id, outcome: "converted" });
  });

  it("without a configured policy the table is unrestricted (default)", async () => {
    const { fake, asBearer } = setup();
    const { officer, officer2 } = people(fake);
    fake.state.tables.visits = [{ id: "v3", officer_id: officer2.id }];
    const res = await asBearer(fake.tokenFor(officer)).from("visits").select("id");
    expect(res.data).toEqual([{ id: "v3" }]);
  });
});

describe("admin fake: PostgREST filter values are literal (no injection)", () => {
  function withRows() {
    const s = setup();
    s.fake.state.tables.profiles = [
      { id: "a", username: "ravi", role: "officer" },
      { id: "b", username: "anu", role: "admin" },
      { id: "c", username: "ravi,role.eq.admin", role: "officer" },
      { id: "d", username: "x)&role=eq.admin", role: "officer" },
      { id: "e", username: 'q"uote', role: "officer" },
    ];
    return s;
  }
  const ids = (rows: { id: string }[] | null) => (rows ?? []).map((r) => r.id).sort();

  it.each([
    ["ravi,role.eq.admin", ["c"]],
    ["x)&role=eq.admin", ["d"]],
    ['q"uote', ["e"]],
    ["ravi&select=*", []],
    ["eq.anu", []],
    ["*", []],
    ["", []],
  ])("eq('username', %j) matches only the literal value", async (value, expected) => {
    const { admin } = withRows();
    const res = await admin.from("profiles").select("id").eq("username", value);
    expect(res.error).toBeNull();
    expect(ids(res.data)).toEqual(expected);
  });

  it("in() with comma and parenthesis values matches each value literally", async () => {
    const { admin } = withRows();
    const res = await admin.from("profiles").select("id").in("username", ["ravi,role.eq.admin", "x)&role=eq.admin", "nobody"]);
    expect(res.error).toBeNull();
    expect(ids(res.data)).toEqual(["c", "d"]);
  });

  it("an injected extra param in a value does not add a filter or change the projection", async () => {
    const { admin } = withRows();
    const res = await admin.from("profiles").select("id").eq("role", "officer&username=eq.ravi");
    expect(res.data).toEqual([]);
    const res2 = await admin.from("profiles").select("id").eq("username", "ravi&select=role");
    expect(res2.data).toEqual([]);
  });
});

// ---- apikey and recording ---------------------------------------------------------------------------
describe("admin fake: apikey must be the project's anon (or service) key", () => {
  it.each([
    ["/rest/v1/profiles?select=id", "GET"],
    ["/storage/v1/object/sign/visit-photos", "POST"],
  ])("%s with a wrong apikey → 401", async (path, method) => {
    const { fake } = setup();
    const res = await raw(fake, path, {
      method,
      headers: { apikey: "not-the-anon-key", authorization: `Bearer ${FAKE_SERVICE_KEY}` },
      body: method === "POST" ? { paths: [], expiresIn: 60 } : undefined,
    });
    expect(res.status).toBe(401);
  });

  it.each([
    ["/rest/v1/profiles?select=id", "GET"],
    ["/storage/v1/object/sign/visit-photos", "POST"],
  ])("%s with no apikey → 401", async (path, method) => {
    const { fake } = setup();
    const res = await raw(fake, path, {
      method,
      headers: { authorization: `Bearer ${FAKE_SERVICE_KEY}` },
      body: method === "POST" ? { paths: [], expiresIn: 60 } : undefined,
    });
    expect(res.status).toBe(401);
  });

  it("a user JWT used as apikey → 401", async () => {
    const { fake } = setup();
    const { officer, adminUser } = people(fake);
    for (const jwt of [fake.tokenFor(officer), fake.tokenFor(adminUser)]) {
      const rest = await raw(fake, "/rest/v1/profiles?select=id", { headers: { apikey: jwt, authorization: `Bearer ${jwt}` } });
      expect(rest.status).toBe(401);
      const adm = await raw(fake, "/auth/v1/admin/users", {
        method: "POST",
        headers: { apikey: jwt, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
        body: { email: "n@x.test", password: "pw" },
      });
      expect(adm.status).toBe(401);
    }
    expect(fake.state.users).toHaveLength(3);
  });

  it("a custom anonKey replaces the default", async () => {
    const fake = createFake({ anonKey: "other-anon" });
    const h = (apikey: string) => ({ headers: { apikey, authorization: `Bearer ${FAKE_SERVICE_KEY}` } });
    expect((await raw(fake, "/rest/v1/profiles?select=id", h("other-anon"))).status).toBe(200);
    expect((await raw(fake, "/rest/v1/profiles?select=id", h(FAKE_ANON_KEY))).status).toBe(401);
  });

  it("the anon key and the service key are both accepted as apikey", async () => {
    const { fake } = setup();
    for (const apikey of [FAKE_ANON_KEY, FAKE_SERVICE_KEY]) {
      const res = await raw(fake, "/rest/v1/profiles?select=id", { headers: { apikey, authorization: `Bearer ${FAKE_SERVICE_KEY}` } });
      expect(res.status, apikey).toBe(200);
    }
  });

  it("GoTrue also refuses a wrong or missing apikey (password grant and admin users)", async () => {
    const { fake } = setup();
    fake.addUser({ email: "a@x.test", password: "pw" });
    for (const headers of [{}, { apikey: "wrong" }] as Record<string, string>[]) {
      const grant = await raw(fake, "/auth/v1/token?grant_type=password", { method: "POST", headers, body: { email: "a@x.test", password: "pw" } });
      expect(grant.status, `grant ${JSON.stringify(headers)}`).toBe(401);
      const adm = await raw(fake, "/auth/v1/admin/users", {
        method: "POST",
        headers: { ...headers, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
        body: { email: "n@x.test", password: "pw" },
      });
      expect(adm.status, `admin ${JSON.stringify(headers)}`).toBe(401);
    }
  });
});

describe("admin fake: every request is recorded", () => {
  it("records successes, rejections, unknown routes and injected failures in order", async () => {
    const { fake, anon, admin } = setup();
    fake.addUser({ email: "a@x.test", password: "pw", role: "admin" });
    await anon.auth.signInWithPassword({ email: "a@x.test", password: "pw" });
    await admin.auth.admin.createUser({ email: "n@x.test", password: "pw" });
    await anon.auth.admin.createUser({ email: "m@x.test", password: "pw" }); // rejected
    await admin.from("profiles").select("id");
    await admin.storage.from("visit-photos").createSignedUrls(["u1/a.jpg"], 601); // rejected
    await raw(fake, "/nope"); // unknown route
    // Raw requests here: supabase-js retries 503s and timeouts, and each retry is (correctly) its own call.
    const svc = { apikey: FAKE_ANON_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` };
    fake.failNext("/rest/v1/profiles", { status: 500 });
    expect((await raw(fake, "/rest/v1/profiles", { headers: svc })).status).toBe(500);
    fake.failNext("/rest/v1/profiles", { timeout: true });
    await expect(raw(fake, "/rest/v1/profiles", { headers: svc })).rejects.toThrow();

    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /auth/v1/token",
      "POST /auth/v1/admin/users",
      "POST /auth/v1/admin/users",
      "GET /rest/v1/profiles",
      "POST /storage/v1/object/sign/visit-photos",
      "GET /nope",
      "GET /rest/v1/profiles",
      "GET /rest/v1/profiles",
    ]);
    expect(fake.calls[0]?.search).toBe("?grant_type=password");
    expect(fake.calls[0]?.apikey).toBe(FAKE_ANON_KEY);
    expect(fake.calls[1]?.authorization).toBe(`Bearer ${FAKE_SERVICE_KEY}`);
    expect(fake.calls[2]?.authorization).toBe(`Bearer ${FAKE_ANON_KEY}`);
    expect(fake.calls[1]?.body).toMatchObject({ email: "n@x.test" });
    expect(fake.calls[4]?.body).toMatchObject({ expiresIn: 601, paths: ["u1/a.jpg"] });
  });

  it("reset() clears the call log and state", async () => {
    const { fake, admin } = setup();
    await admin.from("profiles").select("id");
    fake.addUser({ email: "a@x.test", password: "pw" });
    fake.reset();
    expect(fake.calls).toEqual([]);
    expect(fake.state.users).toEqual([]);
  });
});

// ---- node:http wrapper ------------------------------------------------------------------------------
describe("admin fake: http server and control routes", () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
  });

  async function boot() {
    const { server, fake } = startServer(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise<void>((r) => server.close(() => r()));
    return { base, fake };
  }

  it("serves health, seed replaces state, reset clears it, unknown control route 404", async () => {
    const { base, fake } = await boot();
    expect((await fetch(`${base}/__fake/health`)).status).toBe(200);
    fake.addUser({ email: "old@x.test", password: "pw" });
    const seeded = await fetch(`${base}/__fake/seed`, {
      method: "POST",
      body: JSON.stringify({ users: [{ id: "u1", email: "s@x.test", password: "pw", app_metadata: { role: "admin" }, user_metadata: {} }] }),
    });
    expect(seeded.status).toBe(204);
    expect(fake.state.users.map((u) => u.email)).toEqual(["s@x.test"]);
    expect((await fetch(`${base}/__fake/reset`, { method: "POST" })).status).toBe(204);
    expect(fake.state.users).toEqual([]);
    expect((await fetch(`${base}/__fake/nope`, { method: "POST" })).status).toBe(404);
  });

  it("the service-key admin flow works over HTTP", async () => {
    const { base } = await boot();
    const admin = createClient(base, FAKE_SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const made = await admin.auth.admin.createUser({ email: "h@x.test", password: "pw", app_metadata: { role: "officer" } });
    expect(made.error).toBeNull();
    const anon = createClient(base, FAKE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const denied = await anon.auth.admin.createUser({ email: "i@x.test", password: "pw" });
    expect([401, 403]).toContain(denied.error?.status);
  });

  it("a '/__fake/' substring in a query string does not reach the control routes", async () => {
    const { base, fake } = await boot();
    fake.addUser({ email: "keep@x.test", password: "pw" });
    const res = await fetch(`${base}/rest/v1/profiles?username=eq./__fake/reset`, {
      headers: { apikey: FAKE_ANON_KEY, authorization: `Bearer ${FAKE_SERVICE_KEY}` },
    });
    expect(res.status).toBe(200);
    expect(fake.state.users).toHaveLength(1);
  });

  it("a malformed seed body does not crash the server", async () => {
    const { base } = await boot();
    const bad = await fetch(`${base}/__fake/seed`, { method: "POST", body: "{not json" });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect((await fetch(`${base}/__fake/health`)).status).toBe(200);
  });
});
