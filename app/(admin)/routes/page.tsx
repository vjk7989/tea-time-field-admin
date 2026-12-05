import { RouteMap } from "@/components/route-map";
import { requireAdmin } from "@/lib/auth";
import { istTime, istToday } from "@/lib/ist";
import { formatInr } from "@/lib/money";
import { WINDOW_DAYS, isUuid, loadRoute, type RouteData } from "@/lib/route";
import { createSupabase } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const field = "min-h-11 rounded-md border border-input bg-background px-3 text-foreground";

function Empty({ title, text }: { title: string; text?: string }) {
  return (
    <section aria-live="polite" className="rounded-lg border border-border bg-card p-6">
      <h2 className="text-lg font-semibold">{title}</h2>
      {text ? <p className="mt-1 text-muted-foreground">{text}</p> : null}
    </section>
  );
}

function Totals({ d }: { d: RouteData }) {
  const h = Math.floor(d.fieldMinutes / 60);
  const items: [string, string][] = [
    ["Distance", `${d.km} km`],
    ["Time in field", `${h} h ${d.fieldMinutes % 60} min`],
    ["Visits", String(d.visits.length)],
    ["Orders", String(d.orders)],
  ];
  return (
    <dl className="grid grid-cols-2 gap-3 min-[1024px]:grid-cols-4">
      {items.map(([k, v]) => (
        <div key={k} className="rounded-lg border border-border bg-card p-3">
          <dt className="text-sm text-muted-foreground">{k}</dt>
          <dd className="text-xl font-semibold">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export default async function RoutesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdmin();
  const sp = await searchParams;
  const db = await createSupabase();
  const today = istToday();
  const raw = first(sp.officer);
  const officer = isUuid(raw) ? raw.toLowerCase() : raw;
  const date = first(sp.date) ?? today;
  const [{ data: officers, error: officersErr }, result] = await Promise.all([
    db.from("profiles").select("id,full_name").eq("role", "officer").eq("active", true).order("full_name", { ascending: true }),
    loadRoute(db, officer, date),
  ]);
  const list = (officers ?? []) as { id: string; full_name: string }[];
  if (isUuid(officer) && !list.some((o) => o.id === officer)) {
    // An inactive officer's old days stay viewable; keep them in the select so "Show route" keeps them.
    const { data: p } = await db.from("profiles").select("id,full_name").eq("id", officer).eq("role", "officer").maybeSingle();
    if (p) list.push({ id: officer, full_name: `${(p as { full_name: string }).full_name} (inactive)` });
  }

  return (
    <main className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold">Day route</h1>
      <form method="get" className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          Employee
          <select name="officer" defaultValue={officer ?? ""} className={field}>
            <option value="">Choose an employee</option>
            {list.map((o) => (
              <option key={o.id} value={o.id}>
                {o.full_name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Date
          <input type="date" name="date" defaultValue={date} className={field} />
        </label>
        <button type="submit" className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-foreground hover:bg-primary-hover">
          Show route
        </button>
      </form>

      {officersErr ? (
        <p role="alert" className="rounded-lg border border-border bg-card p-4">
          Could not load employees. Try again.
        </p>
      ) : null}
      {result.kind === "error" ? (
        <p role="alert" className="rounded-lg border border-border bg-card p-4">
          Could not load this route. Try again.
        </p>
      ) : null}
      {result.kind === "choose" ? <Empty title="Choose an employee" /> : null}
      {result.kind === "window" ? (
        <Empty title="Date out of range" text={`Routes are kept for ${WINDOW_DAYS} days. Pick a date from the last ${WINDOW_DAYS} days, up to today.`} />
      ) : null}
      {result.kind === "not_checked_in" ? <Empty title={`Not checked in on ${result.date}`} /> : null}
      {result.kind === "ok" ? <Day d={result.data} /> : null}
    </main>
  );
}

function Day({ d }: { d: RouteData }) {
  return (
    <>
      <header>
        <h2 className="text-lg font-semibold">
          {d.officerName} <span className="font-normal text-muted-foreground">on {d.date}</span>
        </h2>
        {d.offSince ? <p className="font-semibold text-[#a85a00]">Location off since {d.offSince}</p> : null}
      </header>
      {d.truncated ? <p role="status" className="rounded-md bg-[#fdf1dc] p-2 text-sm text-[#7a4000]">Showing the first 3,000 location points</p> : null}
      <Totals d={d} />
      <div className="grid gap-4 min-[1024px]:grid-cols-[minmax(0,1fr)_340px]">
        <RouteMap data={d} />
        <section aria-labelledby="timeline" className="flex flex-col gap-3">
          <h3 id="timeline" className="text-base font-semibold">
            Timeline
          </h3>
          <ol className="flex flex-col gap-2">
            {d.visits.map((v) => (
              <li key={v.n} className="rounded-md border border-border bg-card p-2">
                <span className="font-semibold">
                  {v.n}. {v.name}
                </span>
                <br />
                <span className="text-sm text-muted-foreground">
                  {istTime(new Date(v.at))} IST &middot; {v.outcome === "order" ? "Order" : "Not converted"}
                  {v.value != null ? ` · ${formatInr(v.value)}` : ""}
                </span>
              </li>
            ))}
            {d.gaps.map((g) => (
              <li key={g.from} className="rounded-md border border-dashed border-[#a85a00] bg-[#fdf1dc] p-2 text-sm text-[#7a4000]">
                {g.label}
              </li>
            ))}
            {d.visits.length === 0 && d.gaps.length === 0 ? <li className="text-muted-foreground">No visits or location gaps.</li> : null}
          </ol>
        </section>
      </div>
    </>
  );
}
