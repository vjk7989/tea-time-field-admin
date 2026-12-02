import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { createSupabase } from "@/lib/supabase/server";
import { BarChart, LineChart, conversion, formatCount, formatInr, formatPercent, safe } from "@/lib/charts";

export const metadata = { title: "Analytics" };

const RANGES = [7, 30, 90] as const;
const parseRange = (v: string | string[] | undefined): number => (v === "30" ? 30 : v === "90" ? 90 : 7);

type Officer = { officer_id: string; full_name: string; visits: number; orders: number; order_value: number };
type Day = { date: string; visits: number; orders: number; order_value: number };
type Analytics = { per_officer: Officer[]; daily: Day[]; new_shops: number };

const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0 rounded-[var(--radius)] border border-border bg-card p-4 text-card-foreground">
      <h2 className="mb-3 text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ range?: string | string[] }> }) {
  await requireAdmin();
  const days = parseRange((await searchParams).range);
  const db = await createSupabase();
  const { data, error } = await db.rpc("analytics", { p_days: days });
  const a = error || !data ? null : (data as Analytics);

  const officers = (a?.per_officer ?? []).map((o) => ({ ...o, conversion: conversion(o.orders, o.visits) }));
  const daily = a?.daily ?? [];
  const totals = daily.reduce(
    (t, d) => ({ visits: t.visits + safe(d.visits), orders: t.orders + safe(d.orders), value: t.value + safe(d.order_value) }),
    { visits: 0, orders: 0, value: 0 },
  );
  const stats: [string, string][] = [
    ["Visits", formatCount(totals.visits)],
    ["Orders", formatCount(totals.orders)],
    ["Order value", formatInr(totals.value)],
    ["Conversion", formatPercent(conversion(totals.orders, totals.visits))],
    ["New shops", formatCount(a?.new_shops)],
  ];

  return (
    <main className="min-w-0 space-y-4 p-1">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Analytics</h1>
        <div role="group" aria-label="Date range" className="flex gap-2">
          {RANGES.map((r) => (
            <Link
              key={r}
              href={`/analytics?range=${r}`}
              role="button"
              aria-pressed={r === days}
              className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border px-3.5 font-medium focus-visible:outline-2 focus-visible:outline-ring ${r === days ? "border-primary bg-primary text-primary-foreground" : "border-input bg-card text-foreground hover:bg-muted"}`}
            >
              {r} days
            </Link>
          ))}
        </div>
      </header>

      {!a ? (
        <p role="alert" className="rounded-md bg-red-soft p-3 text-destructive">
          Analytics are unavailable right now. Try again shortly.
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 min-[900px]:grid-cols-5">
            {stats.map(([k, v]) => (
              <div key={k} className="rounded-[var(--radius)] border border-border bg-card p-3">
                <dt className="text-sm text-muted-foreground">{k}</dt>
                <dd className="text-lg font-semibold">{v}</dd>
              </div>
            ))}
          </dl>
          <div className="grid grid-cols-1 gap-4 min-[900px]:grid-cols-2">
            <Card title="Visits by officer">
              <BarChart title={`Visits by officer, last ${days} days`} items={officers.map((o) => ({ label: o.full_name, value: o.visits }))} fmt={formatCount} />
            </Card>
            <Card title="Order value by officer">
              <BarChart title={`Order value by officer, last ${days} days`} items={officers.map((o) => ({ label: o.full_name, value: o.order_value }))} fmt={formatInr} />
            </Card>
            <Card title="Daily visits">
              <LineChart title={`Daily visits, last ${days} days`} series={[{ name: "Visits", points: daily.map((d) => ({ x: shortDate(d.date), y: d.visits })) }]} fmt={formatCount} />
            </Card>
            <Card title="Daily order value">
              <LineChart title={`Daily order value, last ${days} days`} series={[{ name: "Order value", points: daily.map((d) => ({ x: shortDate(d.date), y: d.order_value })) }]} fmt={formatInr} />
            </Card>
          </div>
          <section aria-label="Officer summary" className="min-w-0 rounded-[var(--radius)] border border-border bg-card p-4">
            <h2 className="mb-3 text-base font-semibold">Officer summary</h2>
            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Officer summary table">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="text-muted-foreground">
                    <th scope="col" className="py-2 pr-3 font-medium">Officer</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Visits</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Orders</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Order value</th>
                    <th scope="col" className="py-2 text-right font-medium">Conversion</th>
                  </tr>
                </thead>
                <tbody>
                  {officers.map((o) => (
                    <tr key={o.officer_id} className="border-t border-border">
                      <th scope="row" className="py-2 pr-3 font-medium">{o.full_name}</th>
                      <td className="py-2 pr-3 text-right">{formatCount(o.visits)}</td>
                      <td className="py-2 pr-3 text-right">{formatCount(o.orders)}</td>
                      <td className="py-2 pr-3 text-right">{formatInr(o.order_value)}</td>
                      <td className="py-2 text-right">{formatPercent(o.conversion)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </main>
  );
}
