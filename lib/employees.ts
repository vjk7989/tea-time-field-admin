import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { istClock } from "@/lib/visits";

export const SIGN_S = 600;
export const SIGN_TIMEOUT_MS = 4000;
export const SELFIE_BUCKET = "checkin-selfies";
/** Exactly `checkin-selfies/<uuid>/<YYYY-MM-DD>/<uuid>.jpg`; anything else is never signed. */
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const SELFIE_PATH = new RegExp(`^${SELFIE_BUCKET}/${UUID}/[0-9]{4}-[0-9]{2}-[0-9]{2}/${UUID}[.]jpg$`);
const COLS =
  "id,username,full_name,hq,active,beat,distributor_name,joint_working,joint_role,joint_name,checked_in_at,work_started_at,selfie_path,visits_today,orders_today,last_seen,status,location_off_since,location_mismatch";

const STATUSES = ["not_checked_in", "checked_in", "working", "finished"] as const;
export type Status = (typeof STATUSES)[number];

const viewRow = z.object({
  id: z.string(),
  username: z.string(),
  full_name: z.string(),
  hq: z.string().nullable(),
  active: z.boolean(),
  beat: z.string().nullable(),
  distributor_name: z.string().nullable(),
  joint_working: z.boolean().nullable(),
  joint_role: z.string().nullable(),
  joint_name: z.string().nullable(),
  checked_in_at: z.string().nullable(),
  work_started_at: z.string().nullable(),
  selfie_path: z.string().nullable(),
  visits_today: z.number().nullable(),
  orders_today: z.number().nullable(),
  last_seen: z.string().nullable(),
  status: z.enum(STATUSES),
  location_off_since: z.string().nullable(),
  /** 014; absent on a database that has not run it. */
  location_mismatch: z.boolean().nullish(),
});
type ViewRow = z.infer<typeof viewRow>;

export type Seen = { kind: "never" | "ago" | "off"; text: string };
export type EmployeeRow = {
  id: string;
  officer: string;
  username: string;
  hq: string;
  beat: string;
  distributor: string;
  joint: string;
  status: Status;
  active: boolean;
  /** HH:MM IST, or null when not checked in. */
  checkin: { time: string | null; selfieUrl: string | null };
  visits: number;
  orders: number;
  seen: Seen;
  /** A web and an app ping disagree on where the officer is (014). */
  mismatch: boolean;
  route: string;
  actions: null;
};

export function seenOf(r: Pick<ViewRow, "last_seen" | "location_off_since">, now: Date): Seen {
  if (r.location_off_since) return { kind: "off", text: `Location off since ${istClock(r.location_off_since)}` };
  if (!r.last_seen) return { kind: "never", text: "never today" };
  const min = Math.max(0, Math.floor((now.getTime() - Date.parse(r.last_seen)) / 60_000));
  return { kind: "ago", text: `${min} min ago` };
}

export const jointOf = (r: Pick<ViewRow, "joint_working" | "joint_role" | "joint_name">) =>
  r.joint_working ? [r.joint_role, r.joint_name].filter(Boolean).join(" · ") || "Yes" : "No";

/** One createSignedUrls call for the selfie paths that came from DB rows; any failure or timeout yields no URLs. */
export async function signSelfies(db: SupabaseClient, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const prefix = `${SELFIE_BUCKET}/`;
  const names = [...new Set(paths.filter((p) => SELFIE_PATH.test(p)))].map((p) => p.slice(prefix.length));
  if (names.length === 0) return out;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      db.storage.from(SELFIE_BUCKET).createSignedUrls(names, SIGN_S),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SIGN_TIMEOUT_MS))),
    ]);
    for (const r of res?.data ?? []) if (r.signedUrl && r.path) out.set(prefix + r.path, r.signedUrl);
  } catch {
    // thumbnails are omitted
  } finally {
    clearTimeout(timer);
  }
  return out;
}

export async function loadEmployees(db: SupabaseClient, date: string, now: Date = new Date()): Promise<EmployeeRow[]> {
  const { data, error } = await db.from("employee_today_v").select(COLS).order("full_name", { ascending: true });
  if (error) throw new Error("bad_response");
  const parsed = z.array(viewRow).safeParse(data);
  if (!parsed.success) throw new Error("bad_response");
  const rows = parsed.data;
  const urls = await signSelfies(db, rows.flatMap((r) => (r.selfie_path ? [r.selfie_path] : [])));
  return rows.map((r) => ({
    id: r.id,
    officer: r.full_name,
    username: r.username,
    hq: r.hq ?? "—",
    beat: r.beat ?? "—",
    distributor: r.distributor_name ?? "—",
    joint: jointOf(r),
    status: r.status,
    active: r.active,
    checkin: { time: r.checked_in_at ? istClock(r.checked_in_at) : null, selfieUrl: (r.selfie_path && urls.get(r.selfie_path)) || null },
    visits: r.visits_today ?? 0,
    orders: r.orders_today ?? 0,
    seen: seenOf(r, now),
    mismatch: r.location_mismatch === true,
    route: `/routes?${new URLSearchParams({ officer: r.id, date })}`,
    actions: null,
  }));
}
