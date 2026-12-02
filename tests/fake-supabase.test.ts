import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createFake, FAKE_ANON_KEY, ownerPolicy } from "./fake-supabase/handler.ts";

const URL_ = "http://fake.local";
function setup() {
  const fake = createFake();
  const client = (key: string) => createClient(URL_, key, { global: { fetch: fake.fetch }, auth: { persistSession: false } });
  return { fake, anon: client(FAKE_ANON_KEY), admin: client(fake.serviceKey) };
}

describe("admin fake: GoTrue admin", () => {
  it("rejects createUser without the service key", async () => {
    const { fake, anon } = setup();
    fake.addUser({ email: "a@x.test", password: "pw", role: "admin" });
    const login = await anon.auth.signInWithPassword({ email: "a@x.test", password: "pw" });
    const authed = createClient(URL_, FAKE_ANON_KEY, {
      global: { fetch: fake.fetch, headers: { Authorization: `Bearer ${login.data.session?.access_token}` } },
      auth: { persistSession: false },
    });
    const res = await authed.auth.admin.createUser({ email: "b@x.test", password: "pw" });
    expect(res.error?.status).toBe(403);
  });

  it("creates, rejects duplicate email with 422 email_exists, and bans", async () => {
    const { anon, admin } = setup();
    const made = await admin.auth.admin.createUser({ email: "e@x.test", password: "pw", app_metadata: { role: "employee" } });
    expect(made.error).toBeNull();
    const dup = await admin.auth.admin.createUser({ email: "e@x.test", password: "pw" });
    expect(dup.error?.status).toBe(422);
    expect(dup.error?.code).toBe("email_exists");
    expect((await anon.auth.signInWithPassword({ email: "e@x.test", password: "pw" })).error).toBeNull();
    await admin.auth.admin.updateUserById(made.data.user!.id, { ban_duration: "876000h" });
    const banned = await anon.auth.signInWithPassword({ email: "e@x.test", password: "pw" });
    expect(banned.error?.status).toBe(400);
  });
});

describe("admin fake: signed URLs", () => {
  it("createSignedUrls returns sign URLs and refuses expiresIn > 600", async () => {
    const { fake, admin } = setup();
    fake.state.storage["visits/u1/a.jpg"] = { contentType: "image/jpeg", size: 1, data: "AA==" };
    const ok = await admin.storage.from("visits").createSignedUrls(["u1/a.jpg", "u1/missing.jpg"], 600);
    expect(ok.error).toBeNull();
    expect(ok.data?.[0]?.signedUrl).toContain("/storage/v1/object/sign/visits/u1/a.jpg?token=");
    expect(ok.data?.[1]?.error).toBeTruthy();
    const bad = await admin.storage.from("visits").createSignedUrls(["u1/a.jpg"], 601);
    expect(bad.error).toBeTruthy();
  });
});

describe("admin fake: policies on PATCH", () => {
  it("an officer cannot reassign its row to another officer (403 42501, nothing written); the service key can", async () => {
    const fake = createFake({ policies: { visits: ownerPolicy("officer_id") } });
    const o1 = fake.addUser({ email: "o1@x.test", password: "pw", role: "officer" });
    const o2 = fake.addUser({ email: "o2@x.test", password: "pw", role: "officer" });
    fake.state.tables.visits = [
      { id: "v1", officer_id: o1.id, note: "a" },
      { id: "v2", officer_id: o1.id, note: "b" },
    ];
    const asO1 = createClient(URL_, FAKE_ANON_KEY, {
      global: { fetch: fake.fetch, headers: { Authorization: `Bearer ${fake.tokenFor(o1)}` } },
      auth: { persistSession: false },
    });
    const bad = await asO1.from("visits").update({ officer_id: o2.id }).eq("officer_id", o1.id);
    expect(bad.status).toBe(403);
    expect(bad.error?.code).toBe("42501");
    expect(fake.state.tables.visits?.map((r) => r.officer_id)).toEqual([o1.id, o1.id]);
    const ok = await asO1.from("visits").update({ note: "z" }).eq("id", "v1");
    expect(ok.error).toBeNull();
    const svc = createClient(URL_, FAKE_ANON_KEY, {
      global: { fetch: fake.fetch, headers: { Authorization: `Bearer ${fake.serviceKey}` } },
      auth: { persistSession: false },
    });
    expect((await svc.from("visits").update({ officer_id: o2.id }).eq("id", "v1")).error).toBeNull();
    expect(fake.state.tables.visits?.[0]?.officer_id).toBe(o2.id);
  });
});
