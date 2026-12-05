import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { decryptPhone, maskPhone } from "@/lib/crypto";
import { env } from "@/lib/env";
import { istToday } from "@/lib/ist";

export const ROW_LIMIT = 500;
export const SHOP_FAR_M = 150;
export const PING_FAR_M = 500;
const SIGN_S = 600;
const ID_CHUNK = 100;
const KINDS = ["shop_front", "shop_banner", "shop_selfie"] as const;
export type Kind = (typeof KINDS)[number];
export const KIND_LABEL: Record<Kind, string> = { shop_front: "Shop front", shop_banner: "Shop banner", shop_selfie: "Selfie with shopkeeper" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isVisitId = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export type Filters = { date: string; officer: string; outcome: "" | "order" | "not_converted" };

/** Invalid values fall back to the defaults: today, no officer, any outcome. */
export function parseFilters(sp: Record<string, string | string[] | undefined>, now: Date = new Date()): Filters {
  const today = istToday(now);
  const date = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v && v <= today)
    .catch(today)
    .parse(first(sp.date));
  const officer = z
    .string()
    .regex(UUID_RE)
    .transform((v) => v.toLowerCase())
    .catch("")
    .parse(first(sp.officer));
  const o = first(sp.outcome);
  const outcome: Filters["outcome"] = o === "order" || o === "not_converted" ? o : "";
  return { date, officer, outcome };
}

const visitRow = z.object({
  id: z.string(),
  officer_name: z.string(),
  created_at: z.string(),
  shop_name: z.string(),
  shopkeeper_name: z.string().nullable(),
  area: z.string().nullable(),
  phone_enc: z.string().nullable(),
  outcome: z.enum(["order", "not_converted"]),
  order_value: z.union([z.null(), z.coerce.number()]),
  order_notes: z.string().nullable(),
  not_converted_reason: z.string().nullable(),
  audio_path: z.string().nullable(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
});
const photoRow = z.object({
  kind: z.enum(KINDS),
  path: z.string(),
  lat: z.number(),
  lng: z.number(),
  accuracy_m: z.number(),
  taken_at: z.string(),
  distance_from_shop_m: z.number().nullable(),
  ping_distance_m: z.number().nullable(),
});
const checkRow = z.object({ visit_id: z.string(), distance_from_shop_m: z.number().nullable(), ping_distance_m: z.number().nullable() });

const COLS = "id,officer_name,created_at,shop_name,shopkeeper_name,area,phone_enc,outcome,order_value,order_notes,not_converted_reason,audio_path,lat,lng";

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new Error("bad_response");
  return r.data;
}

const dataKey = () => Buffer.from(env().FIELD_ASSIST_DATA_KEY, "base64");

export type VisitListRow = {
  id: string;
  time: string;
  shop: string;
  failed: boolean;
  shopkeeper: string;
  phone: string;
  officer: string;
  area: string;
  outcome: "order" | "not_converted";
  value: number | null;
};

/** A photo fails when it is far from the shop, far from the tracked location, or has no tracked location nearby. */
export const photoFails = (p: { distance_from_shop_m: number | null; ping_distance_m: number | null }) =>
  (p.distance_from_shop_m != null && p.distance_from_shop_m > SHOP_FAR_M) || p.ping_distance_m == null || p.ping_distance_m > PING_FAR_M;

export const istClock = (iso: string, seconds = false) => new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(11, seconds ? 19 : 16);

export async function loadVisits(db: SupabaseClient, f: Filters): Promise<{ rows: VisitListRow[]; truncated: boolean }> {
  let q = db.from("visits_v").select(COLS).eq("work_date", f.date);
  if (f.officer) q = q.eq("officer_id", f.officer);
  if (f.outcome) q = q.eq("outcome", f.outcome);
  const { data, error } = await q.order("created_at", { ascending: true }).limit(ROW_LIMIT + 1);
  if (error) throw new Error("bad_response");
  const all = parse(z.array(visitRow), data);
  const truncated = all.length > ROW_LIMIT;
  const visits = all.slice(0, ROW_LIMIT);

  const failed = new Set<string>();
  for (let i = 0; i < visits.length; i += ID_CHUNK) {
    const ids = visits.slice(i, i + ID_CHUNK).map((v) => v.id);
    const { data: ph, error: e2 } = await db.from("photos").select("visit_id,distance_from_shop_m,ping_distance_m").in("visit_id", ids);
    if (e2) throw new Error("bad_response");
    for (const p of parse(z.array(checkRow), ph)) if (photoFails(p)) failed.add(p.visit_id);
  }
  const key = dataKey();
  return {
    truncated,
    rows: visits.map((v) => ({
      id: v.id,
      time: istClock(v.created_at),
      shop: v.shop_name,
      failed: failed.has(v.id),
      shopkeeper: v.shopkeeper_name ?? "—",
      phone: maskPhone(v.phone_enc ? decryptPhone(v.phone_enc, key) : null),
      officer: v.officer_name,
      area: v.area ?? "—",
      outcome: v.outcome,
      value: v.order_value,
    })),
  };
}

export type Check = { text: string; ok: boolean };
export type PhotoView = {
  kind: Kind;
  missing: false;
  url: string | null;
  lat: number;
  lng: number;
  accuracy: number;
  takenAt: string;
  shopCheck: Check | null;
  pingCheck: Check;
};
export type MissingPhoto = { kind: Kind; missing: true };
export type VisitDetail = {
  id: string;
  shop: string;
  shopkeeper: string;
  phone: string;
  officer: string;
  area: string;
  at: string;
  outcome: "order" | "not_converted";
  value: number | null;
  notes: string | null;
  reason: string | null;
  lat: number | null;
  lng: number | null;
  photos: (PhotoView | MissingPhoto)[];
  audioUrl: string | null;
  /** A voice note was recorded (audioUrl is null when its storage object is missing). */
  hasAudio: boolean;
};

export function shopCheck(d: number | null): Check | null {
  if (d == null) return null;
  const m = Math.round(d);
  return d > SHOP_FAR_M ? { ok: false, text: `${m} m from shop (over ${SHOP_FAR_M} m)` } : { ok: true, text: `${m} m from shop` };
}

export function pingCheck(d: number | null): Check {
  if (d == null) return { ok: false, text: "no tracked location within ±10 min" };
  if (d > PING_FAR_M) return { ok: false, text: `${(d / 1000).toFixed(1)} km from tracked location` };
  return { ok: true, text: `matches tracked location (${Math.round(d)} m)` };
}

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const MEDIA_PATH = new RegExp(`^(visit-photos/${UUID}/[0-9]{4}-[0-9]{2}-[0-9]{2}/${UUID}[.]jpg|visit-audio/${UUID}/[0-9]{4}-[0-9]{2}-[0-9]{2}/${UUID}[.](webm|m4a))$`);

/** `<bucket>/<name>` paths to signed URLs (600 s). URLs are never logged. */
async function signAll(db: SupabaseClient, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const byBucket = new Map<string, string[]>();
  for (const p of paths) {
    if (!MEDIA_PATH.test(p)) continue;
    const i = p.indexOf("/");
    const b = p.slice(0, i);
    byBucket.set(b, [...(byBucket.get(b) ?? []), p.slice(i + 1)]);
  }
  for (const [bucket, names] of byBucket) {
    const { data } = await db.storage.from(bucket).createSignedUrls(names, SIGN_S);
    for (const r of data ?? []) if (r.signedUrl && r.path) out.set(`${bucket}/${r.path}`, r.signedUrl);
  }
  return out;
}

/** null for a non-UUID or unknown id (the page calls notFound()). */
export async function loadVisit(db: SupabaseClient, id: string): Promise<VisitDetail | null> {
  if (!isVisitId(id)) return null;
  const { data, error } = await db.from("visits_v").select(COLS).eq("id", id.toLowerCase()).maybeSingle();
  if (error) throw new Error("bad_response");
  if (!data) return null;
  const v = parse(visitRow, data);
  const { data: ph, error: e2 } = await db
    .from("photos")
    .select("kind,path,lat,lng,accuracy_m,taken_at,distance_from_shop_m,ping_distance_m")
    .eq("visit_id", v.id);
  if (e2) throw new Error("bad_response");
  const photos = parse(z.array(photoRow), ph);
  const urls = await signAll(db, [...photos.map((p) => p.path), ...(v.audio_path ? [v.audio_path] : [])]);
  const phone = v.phone_enc ? decryptPhone(v.phone_enc, dataKey()) : null;
  return {
    id: v.id,
    shop: v.shop_name,
    shopkeeper: v.shopkeeper_name ?? "—",
    phone: phone ?? "unavailable",
    officer: v.officer_name,
    area: v.area ?? "—",
    at: v.created_at,
    outcome: v.outcome,
    value: v.order_value,
    notes: v.order_notes,
    reason: v.not_converted_reason,
    lat: v.lat,
    lng: v.lng,
    hasAudio: v.audio_path != null,
    audioUrl: v.audio_path ? (urls.get(v.audio_path) ?? null) : null,
    photos: KINDS.map((kind): PhotoView | MissingPhoto => {
      const p = photos.find((x) => x.kind === kind);
      if (!p) return { kind, missing: true };
      return {
        kind,
        missing: false,
        url: urls.get(p.path) ?? null,
        lat: p.lat,
        lng: p.lng,
        accuracy: p.accuracy_m,
        takenAt: p.taken_at,
        shopCheck: shopCheck(p.distance_from_shop_m),
        pingCheck: pingCheck(p.ping_distance_m),
      };
    }),
  };
}
