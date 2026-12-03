import type { SupabaseClient } from "@supabase/supabase-js";
import { istToday } from "@/lib/ist";

export type LiveRow = {
  id: string;
  name: string;
  lat: number | null;
  lng: number | null;
  last_seen: string | null;
  status: string;
  visits: number;
  orders: number;
  location_off_since: string | null;
  order_value: number;
};

type ViewRow = {
  id: string;
  full_name: string;
  status: string;
  attendance_id: string | null;
  visits_today: number;
  orders_today: number;
  last_lat: number | null;
  last_lng: number | null;
  last_seen: string | null;
  location_off_since: string | null;
};

/** Today's officers from employee_today_v plus today's order value; null when a query fails. */
export async function loadLive(db: SupabaseClient): Promise<LiveRow[] | null> {
  try {
    return await load(db);
  } catch {
    return null;
  }
}

// Own 5 s limit per query, so a slow database does not sit through postgrest-js's retries.
async function load(db: SupabaseClient): Promise<LiveRow[] | null> {
  const [view, orders] = await Promise.all([
    db
      .from("employee_today_v")
      .select("id,full_name,status,attendance_id,visits_today,orders_today,last_lat,last_lng,last_seen,location_off_since")
      .eq("active", true)
      .order("full_name", { ascending: true })
      .abortSignal(AbortSignal.timeout(5000)),
    db
      .from("visits")
      .select("attendance_id,order_value")
      .eq("outcome", "order")
      .gte("created_at", new Date(`${istToday()}T00:00:00+05:30`).toISOString())
      .abortSignal(AbortSignal.timeout(5000)),
  ]);
  if (view.error || orders.error) return null;
  const value = new Map<string, number>();
  for (const o of (orders.data ?? []) as { attendance_id: string; order_value: number | null }[]) {
    value.set(o.attendance_id, (value.get(o.attendance_id) ?? 0) + (Number(o.order_value) || 0));
  }
  return ((view.data ?? []) as ViewRow[]).map((r) => ({
    id: r.id,
    name: r.full_name,
    lat: r.last_lat,
    lng: r.last_lng,
    last_seen: r.last_seen,
    status: r.status,
    visits: r.visits_today,
    orders: r.orders_today,
    location_off_since: r.location_off_since,
    order_value: r.attendance_id ? (value.get(r.attendance_id) ?? 0) : 0,
  }));
}
