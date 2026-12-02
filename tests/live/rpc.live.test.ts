/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkIn, createLiveUser, hash, istDay, liveEnabled, mgmtAvailable, mgmtSql, photos, ping, purgeLiveUsers, rpc,
  serviceClient, startWork, upload, visit, type LiveUser,
} from "./setup";

// RPC behaviour, one test each (T4.2b AC 4). Error keys are the ones the SQL raises (P0001 message).
describe.skipIf(!liveEnabled)("live RPC", () => {
  const svc = () => serviceClient();
  const officer = (name: string): Promise<LiveUser> => createLiveUser("officer", name);

  afterAll(async () => {
    await purgeLiveUsers();
  });

  it("check_in twice -> already_checked_in", async () => {
    const u = await officer("Live CI");
    expect((await checkIn(u)).error).toBeNull();
    expect((await checkIn(u)).error?.message).toBe("already_checked_in");
  });

  it("check_in with another officer's selfie path -> bad_path (SQL key; record_visit uses bad_photos)", async () => {
    const a = await officer("Live BP A");
    const b = await officer("Live BP B");
    const theirs = await upload(b.client, "checkin-selfies", b.id);
    expect(theirs.error).toBeNull();
    expect((await checkIn(a, { p_selfie_path: theirs.path })).error?.message).toBe("bad_path");
  });

  it("start_work without a fix -> bad_input", async () => {
    const u = await officer("Live SW");
    expect((await checkIn(u)).error).toBeNull();
    const r = await rpc(u.client, "start_work", { p_lat: null, p_lng: null, p_accuracy: null, p_fix_at: null });
    expect(r.error?.message).toBe("bad_input");
  });

  it("record_visit with B's photo path -> bad_photos (the spec's bad_path)", async () => {
    const a = await officer("Live RV A");
    const b = await officer("Live RV B");
    for (const u of [a, b]) {
      expect((await checkIn(u)).error).toBeNull();
      expect((await startWork(u)).error).toBeNull();
    }
    const mine = await photos(a);
    const theirs = await photos(b);
    const r = await visit(a, { p_photos: [mine[0], mine[1], { ...mine[2], path: theirs[0]?.path }] });
    expect(r.error?.message).toBe("bad_photos");
  });

  it("duplicate client_key -> duplicate:true, one visit; another officer's key -> client_key_conflict", async () => {
    const a = await officer("Live DK A");
    const b = await officer("Live DK B");
    for (const u of [a, b]) {
      expect((await checkIn(u)).error).toBeNull();
      expect((await startWork(u)).error).toBeNull();
    }
    const key = randomUUID();
    const first = await visit(a, { p_client_key: key });
    expect(first.error).toBeNull();
    expect(first.data.duplicate).toBe(false);
    const again = await visit(a, { p_client_key: key });
    expect(again.error).toBeNull();
    expect(again.data.duplicate).toBe(true);
    expect(again.data.visit_id).toBe(first.data.visit_id);
    const rows = await svc().from("visits").select("id").eq("client_key", key);
    expect(rows.data).toHaveLength(1);
    expect((await visit(b, { p_client_key: key })).error?.message).toBe("client_key_conflict");
  });

  it("a known phone -> seen_before", async () => {
    const a = await officer("Live SB A");
    const b = await officer("Live SB B");
    for (const u of [a, b]) {
      expect((await checkIn(u)).error).toBeNull();
      expect((await startWork(u)).error).toBeNull();
    }
    const phone = hash();
    const first = await visit(a, { p_phone_hash: phone });
    expect(first.error).toBeNull();
    expect(first.data.seen_before).toBeNull();
    const second = await visit(b, { p_phone_hash: phone });
    expect(second.error).toBeNull();
    expect(second.data.seen_before?.by_name).toBe("Live SB A");
  });

  it("a duplicate ping batch accepts 0", async () => {
    const u = await officer("Live PG");
    expect((await checkIn(u)).error).toBeNull();
    expect((await startWork(u)).error).toBeNull();
    const batch = [{ lat: 12.9702, lng: 77.5902, acc: 10, t: new Date(Date.now() + 40_000).toISOString() }];
    const first = await rpc(u.client, "add_pings", { p_points: batch });
    expect(first.data.accepted).toBe(1);
    const second = await rpc(u.client, "add_pings", { p_points: batch });
    expect(second.error).toBeNull();
    expect(second.data.accepted).toBe(0);
  });

  it.skipIf(!mgmtAvailable())("finish_work twice, then auto_reports -> one report, unchanged", async () => {
    const u = await officer("Live FW");
    expect((await checkIn(u)).error).toBeNull();
    expect((await startWork(u)).error).toBeNull();
    expect((await visit(u)).error).toBeNull();
    const f1 = await rpc(u.client, "finish_work");
    const f2 = await rpc(u.client, "finish_work");
    expect(f1.error).toBeNull();
    expect(f2.data.id).toBe(f1.data.id);
    // auto_reports is revoked from every API role: run it as the database owner via the Management API
    await mgmtSql("select public.auto_reports()");
    const reps = await svc().from("daily_reports").select("id, sent_via").eq("officer_id", u.id);
    expect(reps.data).toHaveLength(1);
    expect(reps.data?.[0]).toMatchObject({ id: f1.data.id, sent_via: "finish" });
  });

  it("location_off_since flips once the last ping is older than 5 minutes", async () => {
    const u = await officer("Live LO");
    expect((await checkIn(u)).error).toBeNull();
    expect((await startWork(u)).error).toBeNull();
    const view = async () => (await u.client.from("employee_today_v").select("location_off_since, last_seen").single()).data as any;
    expect((await view()).location_off_since).toBeNull(); // the start_work fix is fresh
    // replace the pings with one 6 minutes old (the service role may write directly)
    await svc().from("location_pings").delete().eq("officer_id", u.id);
    const old = await svc().from("location_pings").insert({ officer_id: u.id, lat: 12.97, lng: 77.59, accuracy_m: 10, recorded_at: new Date(Date.now() - 6 * 60_000).toISOString(), source: "web" });
    expect(old.error).toBeNull();
    expect((await view()).location_off_since).not.toBeNull();
    expect((await ping(u, 0)).data.accepted).toBe(1);
    expect((await view()).location_off_since).toBeNull();
  });

  it("a far photo records ping_distance_m over 500", async () => {
    const u = await officer("Live FP");
    expect((await checkIn(u)).error).toBeNull();
    expect((await startWork(u)).error).toBeNull(); // fix at 12.97, 77.59
    const r = await visit(u, {}, { lat: 12.99, lng: 77.59 }); // about 2.2 km from the ping
    expect(r.error).toBeNull();
    const rows = await svc().from("photos").select("ping_distance_m").eq("visit_id", r.data.visit_id);
    expect(rows.data).toHaveLength(3);
    for (const p of rows.data ?? []) expect(p.ping_distance_m).toBeGreaterThan(500);
  });

  it("today's folder is the IST day (sanity for the path helpers)", () => {
    expect(istDay()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
