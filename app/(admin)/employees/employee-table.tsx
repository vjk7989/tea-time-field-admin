"use client";

import Link from "next/link";
import { Plus } from "lucide-react";
import { useRef, useState } from "react";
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

/** The open Manage sheet is keyed by officer id in EmployeeTable (not by row position), so a refresh that inserts rows cannot re-point it. */
const makeColumns = (onManage: (id: string) => void): Column<EmployeeRow>[] => [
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
            <img src={r.checkin.selfieUrl} alt={`Check-in selfie of ${r.officer}`} width={32} height={32} loading="lazy" className="size-8 shrink-0 rounded-full object-cover" />
          ) : null}
          {r.checkin.time}
        </span>
      ) : (
        "—"
      ),
  },
  { key: "visits", header: "Visits today", cell: (r) => r.visits },
  { key: "orders", header: "Orders", cell: (r) => r.orders },
  { key: "seen", header: "Last seen", cell: (r) => (
      <>
        {r.seen.kind === "off" ? <Badge variant="error">{r.seen.text}</Badge> : r.seen.text}
        {r.mismatch ? <Badge variant="error">Location mismatch</Badge> : null}
      </>
    ),
  },
  {
    key: "route",
    header: "Route",
    cell: (r) => (
      <Link href={r.route} className="inline-flex min-h-11 items-center font-semibold text-brand-deep underline focus-visible:outline-2 focus-visible:outline-ring">
        Route<span className="sr-only"> for {r.officer}</span>
      </Link>
    ),
  },
  { key: "actions", header: "Account", cell: (r) => (
      <Button variant="outline" size="sm" data-manage-id={r.id} onClick={() => onManage(r.id)}>
        Manage<span className="sr-only"> {r.username}</span>
      </Button>
    ),
  },
];

export function EmployeeTable({ rows }: { rows: EmployeeRow[] }) {
  const [manageId, setManageId] = useState<string | null>(null);
  const lastId = useRef(""); // for focus return after the sheet closes
  const managed = manageId ? rows.find((r) => r.id === manageId) : undefined;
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
      <Sheet open={!!managed} onOpenChange={(o) => !o && setManageId(null)}>
        <SheetContent
          aria-describedby={undefined}
          className="min-[601px]:max-w-xl"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            document.querySelector<HTMLElement>(`[data-manage-id="${lastId.current}"]`)?.focus();
          }}
        >
          {managed ? (
            <>
              <SheetHeader>
                <SheetTitle>Manage {managed.officer}</SheetTitle>
              </SheetHeader>
              <OfficerRowActions key={managed.id} id={managed.id} username={managed.username} active={managed.active} />
            </>
          ) : null}
        </SheetContent>
      </Sheet>
      {/* relative: the sr-only (absolute) labels inside must be clipped by this scroll region, not widen the page */}
      <div role="region" aria-label="Employees table" tabIndex={0} className="relative overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring">
        <DataTable columns={makeColumns((id) => {
          lastId.current = id;
          setManageId(id);
        })} rows={rows} empty="No officers yet." className="sm:[&_td]:px-2 sm:[&_th]:px-2 sm:[&_td]:py-1.5" />
      </div>
    </>
  );
}
