"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { DataTable, type Column } from "@/components/ui/table";
import type { PanelData, ReportRow } from "@/lib/reports";
import { openReport } from "./actions";

type Opened = { row: ReportRow; panel: PanelData };

export function ReportPanel({ rows, date }: { rows: ReportRow[]; date: string }) {
  const [read, setRead] = useState<ReadonlySet<string>>(new Set());
  const [opened, setOpened] = useState<Opened | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const open = (row: ReportRow) =>
    start(async () => {
      if (!row.reportId) return;
      const r = await openReport(row.reportId);
      if (!r.ok) {
        setOpened(null);
        setError(r.error);
        return;
      }
      setError(null);
      setOpened({ row, panel: r.panel });
      setRead((s) => new Set(s).add(row.reportId!));
    });

  const close = () => {
    const id = opened?.row.reportId;
    setOpened(null);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-report-id="${id}"]`)?.focus());
  };

  const isUnread = (r: ReportRow) => r.unread && !read.has(r.reportId!);
  const columns: Column<ReportRow>[] = [
    {
      key: "officer",
      header: "Officer",
      cell: (r) => (
        <span className={isUnread(r) ? "font-bold" : undefined} data-unread={isUnread(r) ? "true" : undefined}>
          {r.reportId ? (
            <button
              type="button"
              data-report-id={r.reportId}
              onClick={() => open(r)}
              disabled={pending}
              className="inline-flex min-h-11 items-center text-left font-[inherit] text-brand-deep underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              {r.officer}
              {isUnread(r) ? <span className="sr-only"> (unread)</span> : null}
            </button>
          ) : (
            r.officer
          )}
        </span>
      ),
    },
    { key: "hq", header: "HQ", cell: (r) => r.hq },
    { key: "beat", header: "Beat", cell: (r) => r.beat },
    { key: "distributor", header: "Distributor", cell: (r) => r.distributor },
    { key: "joint", header: "Joint working", cell: (r) => r.joint },
    { key: "checkIn", header: "Check-in", cell: (r) => r.checkIn },
    { key: "finished", header: "Finished", cell: (r) => r.finished },
    { key: "visits", header: "Visits", cell: (r) => r.visits },
    { key: "orders", header: "Orders", cell: (r) => r.orders },
    { key: "value", header: "Order value", cell: (r) => r.value },
    { key: "km", header: "Distance", cell: (r) => r.km },
    { key: "statusLabel", header: "Status", cell: (r) => <span className={isUnread(r) ? "font-bold" : undefined}>{r.statusLabel}</span> },
  ];

  return (
    <>
      <div className="no-print overflow-x-auto">
        <DataTable columns={columns} rows={rows} empty="No active officers." />
      </div>
      {error ? (
        <p role="alert" className="rounded-md bg-[#fdf1dc] p-3 text-[#7a4000]">
          {error}
        </p>
      ) : null}
      {opened ? <Detail key={opened.row.reportId} o={opened} date={date} onClose={close} /> : null}
    </>
  );
}

function Detail({ o, date, onClose }: { o: Opened; date: string; onClose: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const { row, panel } = o;
  const totals: [string, string][] = [
    ["Visits", panel.totals.visits],
    ["Orders", panel.totals.orders],
    ["Order value", panel.totals.value],
    ["Distance", panel.totals.km],
    ["Status", row.statusLabel],
  ];
  const cols: Column<PanelData["visits"][number]>[] = [
    { key: "time", header: "Time", cell: (v) => v.time },
    { key: "shop", header: "Shop", cell: (v) => v.shop },
    { key: "shopkeeper", header: "Shopkeeper", cell: (v) => v.shopkeeper },
    { key: "outcome", header: "Outcome", cell: (v) => v.outcome },
    { key: "value", header: "Value", cell: (v) => v.value },
  ];
  return (
    <section aria-labelledby="report-title" onKeyDown={(e) => e.key === "Escape" && onClose()} className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
      <h2 id="report-title" ref={heading} tabIndex={-1} className="text-lg font-semibold focus:outline-none">
        {row.officer} · {panel.date || date}
      </h2>
      <p className="text-sm text-muted-foreground">
        {row.hq} · Beat: {row.beat} · Distributor: {row.distributor} · Joint working: {row.joint}
      </p>
      <p className="text-sm text-muted-foreground">
        Check-in {row.checkIn} · Finished {row.finished}
      </p>
      <dl className="grid grid-cols-2 gap-3 min-[900px]:grid-cols-5">
        {totals.map(([k, v]) => (
          <div key={k} className="rounded-md border border-border p-3">
            <dt className="text-sm text-muted-foreground">{k}</dt>
            <dd className="text-lg font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      <DataTable columns={cols} rows={panel.visits} empty="No visits recorded." />
      <div className="no-print flex flex-wrap gap-3">
        {panel.totals.visits !== "0" && panel.totals.visits !== "—" ? (
          <Link href={`/routes?officer=${panel.officerId}&date=${panel.date}`} className="inline-flex min-h-11 items-center rounded-md border border-input px-4 font-semibold hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
            Open route
          </Link>
        ) : null}
        <button type="button" onClick={onClose} className="min-h-11 rounded-md border border-input px-4 font-semibold hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
          Close
        </button>
        <button type="button" onClick={() => window.print()} className="min-h-11 rounded-md border border-input px-4 font-semibold hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
          Print / Save as PDF
        </button>
      </div>
    </section>
  );
}
