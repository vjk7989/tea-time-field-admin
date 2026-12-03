import { requireAdmin } from "@/lib/auth";
import { loadReports, parseDate } from "@/lib/reports";
import { createSupabase } from "@/lib/supabase/server";
import { ReportPanel } from "./report-panel";

export const dynamic = "force-dynamic";
export const metadata = { title: "Daily reports" };

export default async function ReportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdmin();
  const date = parseDate((await searchParams).date);
  const db = await createSupabase();
  const rows = await loadReports(db, date).catch(() => null);
  return (
    <main className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold">Daily reports</h1>
      <form method="get" className="no-print flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          Date
          <input type="date" name="date" defaultValue={date} max={parseDate(undefined)} className="min-h-11 rounded-md border border-input bg-background px-3 text-foreground" />
        </label>
        <button type="submit" className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-foreground hover:bg-primary-hover">
          Show reports
        </button>
      </form>
      {rows ? (
        <ReportPanel rows={rows} date={date} />
      ) : (
        <p role="alert" className="rounded-lg border border-border bg-card p-4">
          Reports are unavailable right now. Please try again shortly.
        </p>
      )}
    </main>
  );
}
