"use client";

import Link from "next/link";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/card";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { DataTable, type Column } from "@/components/ui/table";
import type { EmployeeRow, Status } from "@/lib/employees";
import { OfficerForm } from "./officer-form";
import { OfficerRowActions } from "./officer-row-actions";

// react-remove-scroll (Radix scroll lock) injects a <style> and takes its nonce from webpack's `__webpack_nonce__`.
declare let __webpack_nonce__: string | undefined;

/** Same approach as visits/drawer-sheet.tsx: hand the page's CSP nonce to the scroll lock. */
function adoptNonce() {
  if (typeof document === "undefined" || __webpack_nonce__) return;
  const n = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
  if (n) __webpack_nonce__ = n;
}

const STATUS_LABEL: Record<Status, string> = { not_checked_in: "Not checked in", checked_in: "Checked in", working: "Working", finished: "Finished" };
const PILL: Record<Status, "default" | "pending" | "success"> = { not_checked_in: "default", checked_in: "pending", working: "success", finished: "default" };

const columns: Column<EmployeeRow>[] = [
  {
    key: "officer",
    header: "Officer",
    cell: (r) => (
      <span className="flex flex-wrap items-center gap-2">
        <b>{r.officer}</b>
        <Badge variant={r.active ? "success" : "default"}>{r.active ? "Active" : "Inactive"}</Badge>
      </span>
    ),
  },
  { key: "username", header: "Username", cell: (r) => r.username },
  { key: "hq", header: "HQ", cell: (r) => r.hq },
  { key: "beat", header: "Today's beat", cell: (r) => r.beat },
  { key: "distributor", header: "Distributor", cell: (r) => r.distributor },
  { key: "joint", header: "Joint working", cell: (r) => r.joint },
  { key: "status", header: "Today", cell: (r) => <Badge variant={PILL[r.status]}>{STATUS_LABEL[r.status]}</Badge> },
  {
    key: "checkin",
    header: "Check-in",
    cell: (r) =>
      r.checkin.time ? (
        <span className="flex items-center gap-2">
          {r.checkin.selfieUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- signed URL, never next/image (N-12)
            <img src={r.checkin.selfieUrl} alt={`Check-in selfie of ${r.officer}`} width={36} height={36} loading="lazy" className="size-9 rounded-full object-cover" />
          ) : null}
          {r.checkin.time}
        </span>
      ) : (
        "—"
      ),
  },
  { key: "visits", header: "Visits today", cell: (r) => r.visits },
  { key: "orders", header: "Orders", cell: (r) => r.orders },
  { key: "seen", header: "Last seen", cell: (r) => (r.seen.kind === "off" ? <Badge variant="error">{r.seen.text}</Badge> : r.seen.text) },
  {
    key: "route",
    header: "Route",
    cell: (r) => (
      <Link href={r.route} className="inline-flex min-h-11 items-center font-semibold text-brand-deep underline focus-visible:outline-2 focus-visible:outline-ring">
        Route<span className="sr-only"> for {r.officer}</span>
      </Link>
    ),
  },
  { key: "actions", header: "Account", cell: (r) => <OfficerRowActions id={r.id} username={r.username} active={r.active} /> },
];

export function EmployeeTable({ rows }: { rows: EmployeeRow[] }) {
  adoptNonce();
  const working = rows.filter((r) => r.status === "working").length;
  return (
    <>
      <Sheet>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            {rows.length} officers · {working} working now
          </p>
          <SheetTrigger asChild>
            <Button size="sm">
              <Plus className="size-4" aria-hidden="true" />
              Add officer
            </Button>
          </SheetTrigger>
        </div>
        <SheetContent aria-describedby={undefined} className="min-[601px]:max-w-xl">
          <SheetHeader>
            <SheetTitle>Add officer</SheetTitle>
          </SheetHeader>
          <OfficerForm />
        </SheetContent>
      </Sheet>
      {/* relative: the sr-only (absolute) labels inside must be clipped by this scroll region, not widen the page */}
      <div role="region" aria-label="Employees table" tabIndex={0} className="relative overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring">
        <DataTable columns={columns} rows={rows} empty="No officers yet." />
      </div>
    </>
  );
}
