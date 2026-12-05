// Stand-ins for the field-app RPCs, working on the BASE tables only (views are rebuilt by local/views.ts).
// Follows 004 (check_in, start_work), 005 (record_visit, shop_seen), 006 (add_pings), 007 (finish_work,
// build_daily_report) and 013 (auto_reports): same checks, same error strings, same return shapes.
// Not copied: the storage.objects.created_at "recent object" checks (the fake stores no creation time), so only existence is checked.
import { randomUUID } from "node:crypto";
import type { Fake, FakeUser, Row } from "../tests/fake-supabase/handler.ts";
import { haversineM, istDateOf } from "../demo/data.ts";

type Ctx = { user: FakeUser | null; role: string };
type Tables = (name: string) => Row[];

const SEC = 1000;
const MIN = 60 * SEC;
const DAY_MS = 86_400_000;
const IST_MS = 330 * MIN;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function fail(message: string): never {
  throw new Error(message);
}
const ms = (v: unknown) => Date.parse(String(v));
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const trim = (v: unknown): string | null => (typeof v === "string" ? v.trim() : null);
const ll = (r: Row) => ({ lat: Number(r.lat), lng: Number(r.lng) });
const validFix = (lat: number | null, lng: number | null): boolean =>
  lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01);

/** Idempotent (007 build_daily_report): an existing report wins. */
function buildReport(t: Tables, officer: unknown, date: string, via: "finish" | "auto", now: Date): Row {
  const att = t("attendance").find((a) => a.officer_id === officer && a.work_date === date);
  if (!att) fail("no_attendance");
  const existing = t("daily_reports").find((r) => r.officer_id === officer && r.work_date === date);
  if (existing) return existing;
  const from = Date.parse(`${date}T00:00:00Z`) - IST_MS;
  const pings = t("location_pings")
    .filter((p) => p.officer_id === officer && Number(p.accuracy_m) <= 100 && ms(p.recorded_at) >= from && ms(p.recorded_at) < from + DAY_MS)
    .sort((a, b) => ms(a.recorded_at) - ms(b.recorded_at));
  let metres = 0;
  for (let i = 1; i < pings.length; i++) {
    const [p, q] = [pings[i - 1] as Row, pings[i] as Row];
    if (ms(q.recorded_at) - ms(p.recorded_at) <= 300 * SEC) metres += haversineM(ll(p), ll(q));
  }
  const visits = t("visits")
    .filter((v) => v.attendance_id === att.id)
    .sort((a, b) => ms(a.created_at) - ms(b.created_at) || String(a.id).localeCompare(String(b.id)));
  const orders = visits.filter((v) => v.outcome === "order");
  const shops = new Map(t("shops").map((s) => [s.id, s]));
  const summary = {
    beat: att.beat,
    distributor_name: att.distributor_name,
    joint_working: att.joint_working,
    joint_role: att.joint_role,
    joint_name: att.joint_name,
    checked_in_at: att.checked_in_at,
    work_started_at: att.work_started_at,
    work_ended_at: att.work_ended_at,
    visits: visits.length,
    orders: orders.length,
    order_value: orders.reduce((s, v) => s + (Number(v.order_value) || 0), 0),
    km: Math.round(metres / 100) / 10,
    first_visit_at: visits[0]?.created_at ?? null,
    last_visit_at: visits[visits.length - 1]?.created_at ?? null,
    visit_list: visits.map((v) => ({
      at: v.created_at,
      shop_name: shops.get(v.shop_id)?.name,
      shopkeeper_name: shops.get(v.shop_id)?.shopkeeper_name,
      outcome: v.outcome,
      order_value: v.order_value,
    })),
  };
  const row: Row = { id: randomUUID(), officer_id: officer, work_date: date, summary, sent_via: via, sent_at: now.toISOString(), read_at: null };
  t("daily_reports").push(row);
  return row;
}

/** 013 auto_reports: 'auto' reports for IST yesterday and today attendances that have none; started days are ended. Returns the count. */
export function autoReports(fake: Fake, now: Date = new Date()): number {
  const t: Tables = (name) => (fake.state.tables[name] ??= []);
  const days = [istDateOf(now.getTime() - DAY_MS), istDateOf(now.getTime())];
  let count = 0;
  for (const a of [...t("attendance")]) {
    if (!days.includes(String(a.work_date)) || t("daily_reports").some((r) => r.officer_id === a.officer_id && r.work_date === a.work_date)) continue;
    if (a.work_started_at && !a.work_ended_at) a.work_ended_at = now.toISOString();
    buildReport(t, a.officer_id, String(a.work_date), "auto", now);
    count++;
  }
  return count;
}

export function registerFieldRpcs(fake: Fake, clock: () => Date = () => new Date()) {
  const t: Tables = (name) => (fake.state.tables[name] ??= []);
  const today = () => istDateOf(clock().getTime());
  const officer = (ctx: Ctx): string => {
    const p = t("profiles").find((x) => x.id === ctx.user?.id && x.role === "officer" && x.active);
    return p ? String(p.id) : fail("not_officer");
  };
  const attendanceOf = (uid: string) => t("attendance").find((a) => a.officer_id === uid && a.work_date === today());

  /** 006 _insert_pings for one source. */
  function insertPings(uid: string, points: unknown, source: string, device: string | null = null) {
    if (!Array.isArray(points) || points.length > 60) fail("bad_input");
    const att = attendanceOf(uid);
    if (!att || !att.work_started_at) return { accepted: 0, rejected: points.length, tracking: false };
    const start = ms(att.work_started_at);
    const end = att.work_ended_at ? ms(att.work_ended_at) : null;
    const now = clock().getTime();
    let rejected = 0;
    let accepted = 0;
    const parsed: { t: number; lat: number; lng: number; acc: number }[] = [];
    for (const el of points as unknown[]) {
      const o = el && typeof el === "object" ? (el as Row) : null;
      const [lat, lng, acc, at] = [num(o?.lat), num(o?.lng), num(o?.acc), typeof o?.t === "string" ? Date.parse(o.t) : NaN];
      if (lat === null || lng === null || acc === null || Number.isNaN(at)) rejected++;
      else parsed.push({ t: at, lat, lng, acc });
    }
    parsed.sort((x, y) => x.t - y.t);
    const mine = t("location_pings").filter((p) => p.officer_id === uid && (p.source ?? "web") === source);
    const limit = 150_000 / 3600; // m/s
    for (const p of parsed) {
      const ok =
        validFix(p.lat, p.lng) &&
        p.acc >= 0.01 && p.acc <= 200 &&
        p.t <= now + 60 * SEC && p.t >= now - 12 * 3600 * SEC &&
        p.t >= start && (end === null || p.t <= end) &&
        !mine.some((q) => Math.abs(ms(q.recorded_at) - p.t) < 25 * SEC);
      let prev: Row | undefined;
      let next: Row | undefined;
      for (const q of mine) {
        const qt = ms(q.recorded_at);
        if (qt <= p.t && (!prev || qt > ms(prev.recorded_at))) prev = q;
        if (qt >= p.t && (!next || qt < ms(next.recorded_at))) next = q;
      }
      const tooFast = (q: Row | undefined) => !!q && haversineM(ll(q), p) > limit * (Math.abs(ms(q.recorded_at) - p.t) / SEC);
      if (!ok || tooFast(prev) || tooFast(next)) {
        rejected++;
        continue;
      }
      const row: Row = { id: randomUUID(), officer_id: uid, lat: p.lat, lng: p.lng, accuracy_m: p.acc, recorded_at: new Date(p.t).toISOString(), source, device_id: device };
      t("location_pings").push(row);
      mine.push(row);
      accepted++;
    }
    return { accepted, rejected, tracking: end === null };
  }

  fake.rpc("check_in", (a, ctx) => {
    const uid = officer(ctx);
    const beat = trim(a.p_beat);
    const distributor = trim(a.p_distributor);
    const joint = a.p_joint_working;
    if (!beat || beat.length > 80 || !distributor || distributor.length > 80 || typeof joint !== "boolean") fail("bad_input");
    let jrole: unknown = null;
    let jname: string | null = null;
    if (joint) {
      jname = trim(a.p_joint_name);
      if (a.p_joint_role !== "TSM" && a.p_joint_role !== "SSO") fail("bad_input");
      if (!jname || jname.length > 60) fail("bad_input");
      jrole = a.p_joint_role;
    }
    const [lat, lng, acc] = [num(a.p_lat), num(a.p_lng), num(a.p_accuracy)];
    const taken = typeof a.p_taken_at === "string" ? Date.parse(a.p_taken_at) : NaN;
    const now = clock().getTime();
    if (!validFix(lat, lng) || acc === null || acc <= 0 || acc > 100 || Number.isNaN(taken) || taken < now - 10 * MIN || taken > now + 60 * SEC) fail("bad_input");
    const path = a.p_selfie_path;
    if (typeof path !== "string" || !new RegExp(`^checkin-selfies/${uid}/${today()}/${UUID}\\.jpg$`).test(path)) fail("bad_path");
    if (!fake.state.storage[path]) fail("missing_object");
    if (attendanceOf(uid)) fail("already_checked_in");
    const id = randomUUID();
    t("attendance").push({
      id, officer_id: uid, work_date: today(), beat, distributor_name: distributor, joint_working: joint, joint_role: jrole, joint_name: jname,
      checked_in_at: new Date(now).toISOString(), checkin_lat: lat, checkin_lng: lng, work_started_at: null, work_ended_at: null,
    });
    t("photos").push({
      id: randomUUID(), officer_id: uid, kind: "checkin_selfie", attendance_id: id, visit_id: null, path, lat, lng, accuracy_m: acc,
      taken_at: new Date(taken).toISOString(), distance_from_shop_m: null, ping_distance_m: null,
    });
    return id;
  });

  fake.rpc("start_work", (a, ctx) => {
    const uid = officer(ctx);
    const att = attendanceOf(uid);
    if (!att) fail("not_checked_in");
    if (att.work_ended_at) fail("day_finished");
    if (att.work_started_at) return att.work_started_at;
    const [lat, lng, acc] = [num(a.p_lat), num(a.p_lng), num(a.p_accuracy)];
    const fix = typeof a.p_fix_at === "string" ? Date.parse(a.p_fix_at) : NaN;
    const now = clock().getTime();
    if (!validFix(lat, lng) || acc === null || acc <= 0 || acc > 100 || Number.isNaN(fix) || fix < now - 120 * SEC || fix > now + 60 * SEC) fail("bad_input");
    att.work_started_at = new Date(now).toISOString();
    if (!t("location_pings").some((p) => p.officer_id === uid && (p.source ?? "web") === "web" && ms(p.recorded_at) === fix)) {
      t("location_pings").push({ id: randomUUID(), officer_id: uid, lat, lng, accuracy_m: acc, recorded_at: new Date(fix).toISOString(), source: "web", device_id: null });
    }
    return att.work_started_at;
  });

  fake.rpc("add_pings", (a, ctx) => insertPings(officer(ctx), a.p_points, "web"));

  // 014 tracker (docs/android-contract.md). tracker_devices is a base table with no read policy (local/db.ts).
  const devices = () => t("tracker_devices");
  const cutoff = () => Date.parse(`${today()}T00:00:00Z`) - IST_MS + 21 * 3600 * SEC;
  const activeOfficer = (id: unknown) => t("profiles").some((p) => p.id === id && p.role === "officer" && p.active);
  const track = (uid: string) => {
    const att = attendanceOf(uid);
    return activeOfficer(uid) && clock().getTime() < cutoff() && !!att?.work_started_at && !att.work_ended_at;
  };
  const deviceOf = (hash: unknown) => {
    const d = typeof hash === "string" ? devices().find((x) => x.token_hash === hash && !x.revoked_at) : undefined;
    return d && activeOfficer(d.officer_id) ? d : undefined;
  };

  fake.rpc("pair_device", (a, ctx) => {
    const uid = officer(ctx);
    if (typeof a.p_device_id !== "string" || !new RegExp(`^${UUID}$`).test(a.p_device_id) || typeof a.p_challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(a.p_challenge)) fail("bad_input");
    const fresh = { officer_id: uid, challenge: a.p_challenge, challenge_expires_at: new Date(clock().getTime() + 10 * MIN).toISOString(), token_hash: null, paired_at: null, revoked_at: null };
    const row = devices().find((d) => d.device_id === a.p_device_id);
    if (row) Object.assign(row, fresh);
    else devices().push({ device_id: a.p_device_id, ...fresh, last_seen_at: null });
    return null;
  });

  fake.rpc(
    "claim_tracker",
    (a) => {
      const d = devices().find((x) => x.device_id === a.p_device_id);
      if (!d || typeof a.p_token_hash !== "string" || !d.challenge || d.challenge !== a.p_challenge || ms(d.challenge_expires_at) <= clock().getTime() || d.token_hash) return false;
      Object.assign(d, { token_hash: a.p_token_hash, paired_at: clock().toISOString(), challenge: null, challenge_expires_at: null });
      return true;
    },
    { anon: true },
  );

  fake.rpc(
    "tracker_status",
    (a) => {
      const d = deviceOf(a.p_token_hash);
      if (!d) return null;
      d.last_seen_at = clock().toISOString();
      const name = t("profiles").find((p) => p.id === d.officer_id)?.full_name;
      return { track: track(String(d.officer_id)), until: `${today()}T21:00:00+05:30`, name };
    },
    { anon: true },
  );

  fake.rpc(
    "tracker_add_pings",
    (a) => {
      const d = deviceOf(a.p_token_hash);
      if (!d) fail("bad_token");
      d.last_seen_at = clock().toISOString();
      const uid = String(d.officer_id);
      // contract keys (accuracy, recorded_at) to the keys insertPings reads (acc, t)
      const points = Array.isArray(a.p_points)
        ? a.p_points.map((e: unknown) => (e && typeof e === "object" ? { lat: (e as Row).lat, lng: (e as Row).lng, acc: (e as Row).accuracy, t: (e as Row).recorded_at } : e))
        : a.p_points;
      if (clock().getTime() >= cutoff()) return { accepted: 0, track: false };
      const r = insertPings(uid, points, "app", String(d.device_id));
      return { accepted: r.accepted, track: track(uid) };
    },
    { anon: true },
  );

  /** Latest visit to the shop (strictly before `before`) with its officer's name. */
  const lastVisit = (shopId: unknown, before = Infinity) => {
    const v = t("visits")
      .filter((x) => x.shop_id === shopId && ms(x.created_at) < before)
      .sort((x, y) => ms(y.created_at) - ms(x.created_at))[0];
    return v ? { v, name: String(t("profiles").find((p) => p.id === v.officer_id)?.full_name ?? "") } : null;
  };
  const seenBefore = (shopId: unknown, before?: number) => {
    const s = lastVisit(shopId, before);
    return s ? { at: s.v.created_at, by_name: s.name } : null;
  };

  fake.rpc("record_visit", (a, ctx) => {
    const uid = officer(ctx);
    const att = attendanceOf(uid);
    if (!att || !att.work_started_at) fail("not_started");
    if (att.work_ended_at) fail("day_finished");
    const key = a.p_client_key;
    if (typeof key !== "string" || !key) fail("bad_input");
    const dup = t("visits").find((v) => v.client_key === key);
    if (dup) {
      if (dup.officer_id !== uid) fail("client_key_conflict");
      return { visit_id: dup.id, duplicate: true, seen_before: seenBefore(dup.shop_id, ms(dup.created_at)) };
    }
    const shopName = trim(a.p_shop_name);
    const keeper = trim(a.p_shopkeeper_name);
    const area = trim(a.p_area) || null;
    const hash = a.p_phone_hash;
    const enc = a.p_phone_enc;
    const outcome = a.p_outcome;
    const [lat, lng] = [num(a.p_lat), num(a.p_lng)];
    if (
      !shopName || shopName.length > 80 || !keeper || keeper.length > 60 || (area !== null && area.length > 120) ||
      typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || typeof enc !== "string" || enc.length < 1 || enc.length > 500 ||
      (outcome !== "order" && outcome !== "not_converted") || !validFix(lat, lng)
    ) fail("bad_input");
    let notes: string | null = null;
    let value: number | null = null;
    const reason = trim(a.p_reason);
    if (outcome === "order") {
      notes = trim(a.p_order_notes);
      value = a.p_order_value == null ? null : num(a.p_order_value);
      if (!notes || notes.length > 1000 || (a.p_order_value != null && (value === null || value < 0 || value > 10_000_000)) || reason !== null) fail("bad_input");
    } else if (reason !== null && !["Price", "Stock full", "Owner absent", "Other"].includes(reason)) fail("bad_input");

    const now = clock().getTime();
    const folder = today();
    const photos = a.p_photos;
    if (!Array.isArray(photos) || photos.length !== 3) fail("bad_photos");
    const kinds: string[] = [];
    const paths: string[] = [];
    const taken: Row[] = [];
    for (const el of photos as unknown[]) {
      const o = el && typeof el === "object" ? (el as Row) : null;
      const [plat, plng, pacc] = [num(o?.lat), num(o?.lng), num(o?.accuracy_m)];
      const at = typeof o?.taken_at === "string" ? Date.parse(o.taken_at) : NaN;
      if (!o || typeof o.kind !== "string" || typeof o.path !== "string" || plat === null || plng === null || pacc === null || Number.isNaN(at)) fail("bad_photos");
      const path = o.path as string;
      const kind = o.kind as string;
      if (
        !["shop_front", "shop_banner", "shop_selfie"].includes(kind) || kinds.includes(kind) || paths.includes(path) ||
        !validFix(plat, plng) || pacc <= 0 || pacc > 100 || at < now - 30 * MIN || at > now + 60 * SEC ||
        !new RegExp(`^visit-photos/${uid}/${folder}/${UUID}\\.jpg$`).test(path) || !fake.state.storage[path] ||
        t("photos").some((p) => p.path === path)
      ) fail("bad_photos");
      kinds.push(kind);
      paths.push(path);
      taken.push({ kind, path, lat: plat, lng: plng, accuracy_m: pacc, taken_at: new Date(at).toISOString() });
    }
    const audio = a.p_audio_path ?? null;
    if (audio !== null && (typeof audio !== "string" || !new RegExp(`^visit-audio/${uid}/${folder}/${UUID}\\.(webm|m4a)$`).test(audio) || !fake.state.storage[audio])) fail("bad_photos");

    // An existing shop (same phone hash) is never overwritten.
    let shop = t("shops").find((s) => s.phone_hash === hash);
    if (!shop) {
      shop = { id: randomUUID(), name: shopName, shopkeeper_name: keeper, area, lat, lng, phone_enc: enc, phone_hash: hash, created_by: uid, created_at: new Date(now).toISOString() };
      t("shops").push(shop);
    }
    const seen = seenBefore(shop.id);
    const visit = randomUUID();
    t("visits").push({
      id: visit, attendance_id: att.id, client_key: key, shop_id: shop.id, officer_id: uid, audio_path: audio, outcome, order_notes: notes,
      order_value: outcome === "order" ? value : null, not_converted_reason: reason, lat, lng, created_at: new Date(now).toISOString(),
    });
    const mine = t("location_pings").filter((p) => p.officer_id === uid);
    for (const p of taken) {
      const at = ms(p.taken_at);
      const near = mine
        .filter((q) => Math.abs(ms(q.recorded_at) - at) <= 10 * MIN)
        .sort((x, y) => Math.abs(ms(x.recorded_at) - at) - Math.abs(ms(y.recorded_at) - at) || ms(x.recorded_at) - ms(y.recorded_at))[0];
      t("photos").push({
        id: randomUUID(), officer_id: uid, ...p, attendance_id: null, visit_id: visit,
        distance_from_shop_m: haversineM(ll(p), ll(shop)), ping_distance_m: near ? haversineM(ll(p), ll(near)) : null,
      });
    }
    return { visit_id: visit, duplicate: false, seen_before: seen };
  });

  fake.rpc("shop_seen", (a, ctx) => {
    const uid = officer(ctx);
    if (typeof a.p_phone_hash !== "string" || !/^[0-9a-f]{64}$/.test(a.p_phone_hash)) fail("bad_input");
    const shop = t("shops").find((s) => s.phone_hash === a.p_phone_hash);
    const s = shop ? lastVisit(shop.id) : null;
    return s ? [{ last_visit_at: s.v.created_at, by_name: s.name, by_me: s.v.officer_id === uid }] : [];
  });

  fake.rpc("finish_work", (_a, ctx) => {
    const uid = officer(ctx);
    const att = attendanceOf(uid);
    if (!att || !att.work_started_at) fail("not_started");
    if (att.work_ended_at) {
      return t("daily_reports").find((r) => r.officer_id === uid && r.work_date === att.work_date) ?? fail("day_finished");
    }
    att.work_ended_at = clock().toISOString();
    return buildReport(t, uid, String(att.work_date), "finish", clock());
  });
}
