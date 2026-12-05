// Smoke test for the local DB server: officer day via supabase-js (check-in to finish), admin views, restart persistence.
//   node --conditions=react-server scripts/local-db-smoke.ts
// Exits non-zero on any failure.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { istDateOf } from "../demo/data.ts";
import { DEMO_EMAIL_DOMAIN } from "../demo/fake.ts";
import { DEMO_ADMIN_PASSWORD, DEMO_OFFICER_PASSWORD, startLocalDb } from "../local/db.ts";
import { FAKE_ANON_KEY } from "../tests/fake-supabase/handler.ts";

function check(ok: unknown, what: string): void {
  if (!ok) throw new Error(`FAIL: ${what}`);
  process.stdout.write(`ok   ${what}\n`);
}
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

async function login(url: string, username: string, password: string): Promise<SupabaseClient> {
  const db = createClient(url, FAKE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await db.auth.signInWithPassword({ email: `${username}@${DEMO_EMAIL_DOMAIN}`, password });
  if (error) throw new Error(`login ${username}: ${error.message}`);
  return db;
}
async function must<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>, what: string): Promise<NonNullable<T>> {
  const { data, error } = await p;
  if (error) throw new Error(`FAIL: ${what}: ${error.message}`);
  return data as NonNullable<T>;
}
async function upload(db: SupabaseClient, bucket: string, uid: string, date: string): Promise<string> {
  const name = `${uid}/${date}/${randomUUID()}.jpg`;
  const { error } = await db.storage.from(bucket).upload(name, JPEG, { contentType: "image/jpeg", upsert: false });
  if (error) throw new Error(`FAIL: upload ${bucket}: ${error.message}`);
  return `${bucket}/${name}`;
}

const dir = mkdtempSync(path.join(tmpdir(), "local-db-smoke-"));
const file = path.join(dir, "db.json");
async function boot() {
  const port = await freePort();
  const started = startLocalDb({ file, port });
  if (!started.server.listening) await new Promise((resolve) => started.server.once("listening", resolve));
  return { ...started, port };
}
let db = await boot();
try {
  const today = istDateOf(Date.now());
  const dayStart = Date.parse(`${today}T00:00:00Z`) - 330 * 60_000;
  const { tables } = db.fake.state;
  const rows = (name: string) => tables[name] ?? [];
  const officer = rows("profiles").find((p) => p.role === "officer" && p.active);
  const admin = rows("profiles").find((p) => p.role === "admin");
  if (!officer || !admin) throw new Error("FAIL: seed has no officer or admin");
  const uid = String(officer.id);
  // Free the officer's today (the demo seeds some days already) so the whole day can be exercised.
  const todayAtt = new Set(rows("attendance").filter((a) => a.officer_id === uid && a.work_date === today).map((a) => a.id));
  const keep = (name: string, drop: (r: Record<string, unknown>) => boolean) => (tables[name] = rows(name).filter((r) => !drop(r)));
  keep("visits", (v) => todayAtt.has(v.attendance_id));
  keep("photos", (p) => todayAtt.has(p.attendance_id));
  keep("attendance", (a) => todayAtt.has(a.id));
  keep("daily_reports", (r) => r.officer_id === uid && r.work_date === today);
  keep("location_pings", (p) => p.officer_id === uid && Date.parse(String(p.recorded_at)) >= dayStart);

  const url = `http://127.0.0.1:${db.port}`;
  const me = await login(url, String(officer.username), DEMO_OFFICER_PASSWORD);
  const fix = (offsetS = 0) => ({ lat: 11.0168, lng: 76.9558, acc: 12, at: new Date(Date.now() + offsetS * 1000).toISOString() });

  const selfie = await upload(me, "checkin-selfies", uid, today);
  const g = fix();
  const checkInArgs = {
    p_beat: "Gandhipuram", p_distributor: "Sri Traders", p_joint_working: false, p_joint_role: null, p_joint_name: null,
    p_lat: g.lat, p_lng: g.lng, p_accuracy: g.acc, p_taken_at: g.at, p_selfie_path: selfie,
  };
  const attId = await must(me.rpc("check_in", checkInArgs), "check_in");
  check(typeof attId === "string", "check_in returns the attendance id");
  const again = await me.rpc("check_in", checkInArgs);
  check(again.error?.message === "already_checked_in", "second check_in raises already_checked_in");
  const early = await me.rpc("record_visit", {});
  check(early.error?.message === "not_started", "record_visit before start_work raises not_started");

  await must(me.rpc("start_work", { p_lat: g.lat, p_lng: g.lng, p_accuracy: g.acc, p_fix_at: g.at }), "start_work");
  const pings = await must(
    me.rpc("add_pings", { p_points: [30, 58].map((s) => ({ lat: g.lat + s * 1e-6, lng: g.lng, acc: 10, t: fix(s).at })) }),
    "add_pings",
  );
  check(pings.accepted === 2 && pings.rejected === 0 && pings.tracking === true, `add_pings accepted 2 (${JSON.stringify(pings)})`);

  // 014 tracker: pair as the officer, claim as anon (the field server's anon client), then status and app pings.
  const anon = createClient(url, FAKE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const deviceId = randomUUID();
  const challenge = "C".repeat(43);
  await must(me.rpc("pair_device", { p_device_id: deviceId, p_challenge: challenge }), "pair_device");
  check((await anon.rpc("claim_tracker", { p_device_id: deviceId, p_challenge: "D".repeat(43), p_token_hash: "t0k" })).data === false, "claim_tracker with a wrong challenge is false");
  check((await anon.rpc("claim_tracker", { p_device_id: deviceId, p_challenge: challenge, p_token_hash: "t0k" })).data === true, "anon claim_tracker succeeds once");
  check((await anon.rpc("claim_tracker", { p_device_id: deviceId, p_challenge: challenge, p_token_hash: "t1k" })).data === false, "second claim_tracker is false");
  const status = await must(anon.rpc("tracker_status", { p_token_hash: "t0k" }), "tracker_status");
  check(status.track === true && status.until.endsWith("T21:00:00+05:30") && typeof status.name === "string", `tracker_status (${JSON.stringify(status)})`);
  check((await anon.rpc("tracker_status", { p_token_hash: "nope" })).data === null, "tracker_status with an unknown token is null");
  const app = await must(anon.rpc("tracker_add_pings", { p_token_hash: "t0k", p_points: [{ lat: g.lat + 0.01, lng: g.lng, accuracy: 10, recorded_at: fix(40).at }] }), "tracker_add_pings");
  check(app.accepted === 1 && app.track === true, `tracker_add_pings accepted 1 (${JSON.stringify(app)})`);
  check((await anon.rpc("tracker_add_pings", { p_token_hash: "nope", p_points: [] })).error?.message === "bad_token", "tracker_add_pings with an unknown token raises bad_token");
  check((await anon.rpc("add_pings", { p_points: [] })).error !== null, "anon cannot call add_pings");
  check((await me.from("tracker_devices").select("*")).data?.length === 0, "an officer cannot read tracker_devices");

  const photos = [];
  for (const kind of ["shop_front", "shop_banner", "shop_selfie"]) {
    photos.push({ kind, path: await upload(me, "visit-photos", uid, today), lat: g.lat, lng: g.lng, accuracy_m: 15, taken_at: fix().at });
  }
  const hash = "ab".repeat(32);
  const visit = await must(
    me.rpc("record_visit", {
      p_client_key: randomUUID(), p_shop_name: "Smoke Stores", p_shopkeeper_name: "R. Kumar", p_area: "RS Puram", p_phone_enc: "enc", p_phone_hash: hash,
      p_lat: g.lat, p_lng: g.lng, p_outcome: "order", p_order_notes: "10 cases", p_order_value: 4200, p_reason: null, p_audio_path: null, p_photos: photos,
    }),
    "record_visit",
  );
  check(visit.duplicate === false && visit.seen_before === null, "record_visit stored a new visit");
  const seen = await must(me.rpc("shop_seen", { p_phone_hash: hash }), "shop_seen");
  check(Array.isArray(seen) && seen[0]?.by_me === true, "shop_seen reports the visit as mine");
  const report = await must(me.rpc("finish_work"), "finish_work");
  check(report.sent_via === "finish" && report.summary.visits === 1, "finish_work returns the report with 1 visit");

  const other = rows("profiles").find((p) => p.role === "officer" && p.id !== uid);
  const foreign = await must(me.from("attendance").select("id").eq("officer_id", String(other?.id)), "own-rows read");
  check(foreign.length === 0, "an officer cannot read another officer's attendance");

  const checkAdmin = async (label: string, base: string) => {
    const boss = await login(base, String(admin.username), DEMO_ADMIN_PASSWORD);
    const day = await must(boss.from("employee_today_v").select("*").eq("id", uid), "employee_today_v");
    check(day.length === 1 && day[0].status === "finished" && day[0].visits_today === 1 && day[0].orders_today === 1, `${label}: employee_today_v shows the officer finished with 1 visit`);
    const appPings = await must(boss.from("location_pings").select("*").eq("officer_id", uid).eq("source", "app"), "location_pings");
    check(appPings.length === 1 && appPings[0].device_id === deviceId, `${label}: admin sees the app ping with its device_id`);
    check(day[0].location_mismatch === true, `${label}: web and app pings 1 km apart set location_mismatch`);
    const vv = await must(boss.from("visits_v").select("*").eq("officer_id", uid).eq("work_date", today), "visits_v");
    check(vv.length === 1 && vv[0].shop_name === "Smoke Stores", `${label}: visits_v has the visit`);
    const list = await must(boss.rpc("reports_for_day", { p_date: today }), "reports_for_day");
    check(list.some((r: { officer_id: string; status: string }) => r.officer_id === uid && r.status === "sent"), `${label}: reports_for_day lists the report`);
  };
  await checkAdmin("live", url);

  await db.close();
  db = await boot();
  check(!db.fresh, "restart loads the saved file");
  check(!("employee_today_v" in JSON.parse(readFileSync(file, "utf8")).tables), "views are not persisted");
  await checkAdmin("restarted", `http://127.0.0.1:${db.port}`);
  process.stdout.write("SMOKE PASSED\n");
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
} finally {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
}
