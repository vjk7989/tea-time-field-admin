/* eslint-disable @typescript-eslint/no-explicit-any */
// Shared helpers for the live SQL/RLS suite (T4.2b). Runs only against a DEV Supabase project.
//   FA_LIVE=1 FA_LIVE_PROJECT_IS_DEV=yes SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=...
// Optional, for the one test that must call auto_reports (revoked from every API role, so only SQL can run it):
//   SUPABASE_ACCESS_TOKEN + FA_LIVE_PROJECT_REF (Management API, same endpoint as scripts/apply-migrations.mjs).
// Nothing in this file prints a key, a token, a password or a JWT. Errors name the variable only.
import { randomBytes, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const liveEnabled = process.env.FA_LIVE === "1" && process.env.FA_LIVE_PROJECT_IS_DEV === "yes";

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

const authOpts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

let service: SupabaseClient | undefined;
/** Service-role client: creates/deletes users and inspects rows. Never handed to the code under test. */
export function serviceClient(): SupabaseClient {
  service ??= createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_ROLE_KEY"), authOpts);
  return service;
}

/** Anon-key client with no session. */
export function anonClient(): SupabaseClient {
  return createClient(need("SUPABASE_URL"), need("SUPABASE_ANON_KEY"), authOpts);
}

export type LiveUser = { id: string; username: string; email: string; password: string; client: SupabaseClient };
const created: string[] = [];

/** Creates a throwaway `zz_live_*` user (role only in app_metadata) and signs it in. */
export async function createLiveUser(role: "officer" | "admin", fullName = "Live Tester"): Promise<LiveUser> {
  const username = `zz_live_${randomBytes(4).toString("hex")}`;
  const email = `${username}@users.field-assist.internal`;
  const password = randomBytes(18).toString("base64url");
  const { data, error } = await serviceClient().auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { username, full_name: fullName },
    app_metadata: { role },
  });
  if (error || !data.user) throw new Error(`createUser failed: ${error?.status ?? "no user"}`);
  created.push(data.user.id);
  const client = anonClient();
  const si = await client.auth.signInWithPassword({ email, password });
  if (si.error) throw new Error(`signIn failed: ${si.error.status ?? "error"}`);
  return { id: data.user.id, username, email, password, client };
}

const BUCKETS = ["checkin-selfies", "visit-photos", "visit-audio"] as const;

/** Deletes everything the live users own, then the users. Always safe to call again. */
export async function purgeLiveUsers(): Promise<void> {
  if (created.length === 0) return;
  const ids = created.splice(0, created.length);
  const svc = serviceClient();
  const failures: string[] = [];
  const step = async (name: string, run: () => PromiseLike<{ error: unknown }>) => {
    try {
      const { error } = await run();
      if (error) failures.push(`${name}: ${(error as { code?: string }).code ?? "error"}`);
    } catch {
      failures.push(`${name}: threw`);
    }
  };
  // FK order: photos, visits, pings, reports, attendance, shops (created_by is restrict), storage, users
  await step("photos", () => svc.from("photos").delete().in("officer_id", ids));
  await step("visits", () => svc.from("visits").delete().in("officer_id", ids));
  await step("location_pings", () => svc.from("location_pings").delete().in("officer_id", ids));
  await step("daily_reports", () => svc.from("daily_reports").delete().in("officer_id", ids));
  await step("attendance", () => svc.from("attendance").delete().in("officer_id", ids));
  await step("shops", () => svc.from("shops").delete().in("created_by", ids));
  for (const id of ids) {
    for (const b of BUCKETS) {
      await step(`storage ${b}`, async () => {
        const days = await svc.storage.from(b).list(id);
        const paths: string[] = [];
        for (const d of days.data ?? []) {
          const files = await svc.storage.from(b).list(`${id}/${d.name}`);
          for (const f of files.data ?? []) paths.push(`${id}/${d.name}/${f.name}`);
        }
        return paths.length ? svc.storage.from(b).remove(paths) : { error: null };
      });
    }
    await step("auth user", () => svc.auth.admin.deleteUser(id));
  }
  if (failures.length) throw new Error(`live cleanup incomplete: ${failures.join("; ")}`);
}

// ---- data helpers -------------------------------------------------------------------------

export const istDay = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
/** A 1x1 JPEG; the bucket checks the declared content type and size. */
export const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);
export const WEBM = Buffer.from("live-audio-fixture"); // content is not inspected; the bucket checks type and size

export type Rpc = { data: any; error: { code?: string; message: string } | null };
export const rpc = (c: SupabaseClient, fn: string, args?: Record<string, unknown>) => c.rpc(fn, args) as unknown as Promise<Rpc>;

/** Uploads `bytes` as `<bucket>/<uid>/<day>/<uuid>.<ext>`; returns { path (DB form incl. bucket), name, error }. */
export async function upload(c: SupabaseClient, bucket: string, uid: string, opts: { ext?: string; type?: string; bytes?: Buffer; name?: string } = {}) {
  const ext = opts.ext ?? (bucket === "visit-audio" ? "webm" : "jpg");
  const name = opts.name ?? `${uid}/${istDay()}/${randomUUID()}.${ext}`;
  const type = opts.type ?? (bucket === "visit-audio" ? "audio/webm" : "image/jpeg");
  const { error } = await c.storage.from(bucket).upload(name, opts.bytes ?? (bucket === "visit-audio" ? WEBM : JPEG), { contentType: type });
  return { path: `${bucket}/${name}`, name, error };
}

export async function checkIn(u: LiveUser, over: Record<string, unknown> = {}): Promise<Rpc> {
  const selfie = await upload(u.client, "checkin-selfies", u.id);
  if (selfie.error) throw new Error(`selfie upload failed: ${selfie.error.message}`);
  return rpc(u.client, "check_in", {
    p_beat: "Beat 1", p_distributor: "Dist", p_joint_working: false, p_joint_role: null, p_joint_name: null,
    p_lat: 12.97, p_lng: 77.59, p_accuracy: 20, p_taken_at: new Date().toISOString(), p_selfie_path: selfie.path, ...over,
  });
}

export const startWork = (u: LiveUser, over: Record<string, unknown> = {}) =>
  rpc(u.client, "start_work", { p_lat: 12.97, p_lng: 77.59, p_accuracy: 20, p_fix_at: new Date(Date.now() - 5000).toISOString(), ...over });

export async function photos(u: LiveUser, over: { lat?: number; lng?: number } = {}) {
  const out: Record<string, unknown>[] = [];
  for (const kind of ["shop_front", "shop_banner", "shop_selfie"]) {
    const up = await upload(u.client, "visit-photos", u.id);
    if (up.error) throw new Error(`photo upload failed: ${up.error.message}`);
    out.push({ kind, path: up.path, lat: over.lat ?? 12.97, lng: over.lng ?? 77.59, accuracy_m: 15, taken_at: new Date().toISOString() });
  }
  return out;
}

export const hash = () => randomBytes(32).toString("hex");

export async function visit(u: LiveUser, over: Record<string, unknown> = {}, photoOver: { lat?: number; lng?: number } = {}): Promise<Rpc> {
  return rpc(u.client, "record_visit", {
    p_client_key: randomUUID(), p_shop_name: "Live Shop", p_shopkeeper_name: "Keeper", p_area: "Area", p_phone_enc: "enc",
    p_phone_hash: hash(), p_lat: 12.9701, p_lng: 77.5901, p_outcome: "order", p_order_notes: "2 cartons", p_order_value: 1500,
    p_reason: null, p_audio_path: null, p_photos: await photos(u, photoOver), ...over,
  });
}

export const ping = (u: LiveUser, secondsAhead = 30) =>
  rpc(u.client, "add_pings", { p_points: [{ lat: 12.9701, lng: 77.5901, acc: 10, t: new Date(Date.now() + secondsAhead * 1000).toISOString() }] });

/** Runs SQL through the Management API (only for what no API role may call). Needs SUPABASE_ACCESS_TOKEN + FA_LIVE_PROJECT_REF. */
export const mgmtAvailable = () => Boolean(process.env.SUPABASE_ACCESS_TOKEN?.trim() && process.env.FA_LIVE_PROJECT_REF?.trim());
export async function mgmtSql(query: string): Promise<any> {
  const res = await fetch(`https://api.supabase.com/v1/projects/${need("FA_LIVE_PROJECT_REF")}/database/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${need("SUPABASE_ACCESS_TOKEN")}`, "content-type": "application/json" },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`management API query failed: HTTP ${res.status}`);
  return res.json();
}

/** A full finished day for B-like fixtures: check in, start, one visit, one ping batch, finish. */
export async function fullDay(u: LiveUser) {
  const ci = await checkIn(u);
  if (ci.error) throw new Error(`check_in failed: ${ci.error.message}`);
  const sw = await startWork(u);
  if (sw.error) throw new Error(`start_work failed: ${sw.error.message}`);
  const v = await visit(u);
  if (v.error) throw new Error(`record_visit failed: ${v.error.message}`);
  const p = await ping(u);
  if (p.error) throw new Error(`add_pings failed: ${p.error.message}`);
  const fin = await rpc(u.client, "finish_work");
  if (fin.error) throw new Error(`finish_work failed: ${fin.error.message}`);
  return { attendanceId: ci.data as string, visitId: v.data.visit_id as string, report: fin.data };
}
