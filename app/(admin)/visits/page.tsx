import Link from "next/link";
import { DataTable, type Column } from "@/components/ui/table";
import { requireAdmin } from "@/lib/auth";
import { formatInr } from "@/lib/money";
import { createSupabase } from "@/lib/supabase/server";
import { loadVisits, parseFilters, ROW_LIMIT, type VisitListRow } from "@/lib/visits";

export const dynamic = "force-dynamic";

const field = "min-h-11 rounded-md border border-input bg-background px-3 text-foreground";

const columns: Column<VisitListRow>[] = [
  { key: "time", header: "Time", cell: (r) => r.time },
  {
    key: "shop",
    header: "Shop",
    cell: (r) => (
      <span className="flex flex-col items-start gap-1">
        <Link href={`/visits/${r.id}`} data-visit-id={r.id} className="inline-flex min-h-11 items-center font-semibold text-brand-deep underline focus-visible:outline-2 focus-visible:outline-ring">
          {r.shop}
        </Link>
        {r.failed ? <span className="rounded-full bg-[#fdf1dc] px-2 py-0.5 text-xs font-semibold text-[#7a4000]">Location check failed</span> : null}
      </span>
    ),
  },
  { key: "shopkeeper", header: "Shopkeeper", cell: (r) => r.shopkeeper },
  { key: "phone", header: "Phone", cell: (r) => r.phone },
  { key: "officer", header: "Officer", cell: (r) => r.officer },
  { key: "area", header: "Area", cell: (r) => r.area },
  { key: "outcome", header: "Outcome", cell: (r) => (r.outcome === "order" ? "Order" : "Not converted") },
  { key: "value", header: "Value", cell: (r) => (r.value == null ? "—" : formatInr(r.value)) },
];

export default async function VisitsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdmin();
  const f = parseFilters(await searchParams);
  const db = await createSupabase();
  const [loaded, { data: officers, error: officersErr }] = await Promise.all([
    loadVisits(db, f).catch(() => null),
    db.from("profiles").select("id,full_name").eq("role", "officer").order("full_name", { ascending: true }),
  ]);
  const { rows, truncated } = loaded ?? { rows: [], truncated: false };
  const list = (officers ?? []) as { id: string; full_name: string }[];
  return (
    <main className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold">Visits</h1>
      <form method="get" className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          Date
          <input type="date" name="date" defaultValue={f.date} className={field} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Employee
          <select name="officer" defaultValue={f.officer} className={field}>
            <option value="">All employees</option>
            {list.map((o) => (
              <option key={o.id} value={o.id}>
                {o.full_name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Outcome
          <select name="outcome" defaultValue={f.outcome} className={field}>
            <option value="">Any outcome</option>
            <option value="order">Order</option>
            <option value="not_converted">Not converted</option>
          </select>
        </label>
        <button type="submit" className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-foreground hover:bg-primary-hover">
          Apply
        </button>
      </form>
      {!loaded || officersErr ? (
        <p role="alert" className="rounded-lg border border-border bg-card p-4">
          {loaded ? "Could not load employees. Try again." : "Could not load visits. Try again."}
        </p>
      ) : null}
      {truncated ? (
        <p role="status" className="rounded-md bg-[#fdf1dc] p-2 text-sm text-[#7a4000]">
          Showing first {ROW_LIMIT} visits
        </p>
      ) : null}
      <div className="overflow-x-auto">
        {loaded ? <DataTable columns={columns} rows={rows} empty="No visits match these filters." /> : null}
      </div>
    </main>
  );
}
