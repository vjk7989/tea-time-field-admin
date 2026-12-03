import { requireAdmin } from "@/lib/auth";
import { loadEmployees } from "@/lib/employees";
import { istToday } from "@/lib/ist";
import { createSupabase } from "@/lib/supabase/server";
import { EmployeeTable } from "./employee-table";

export const dynamic = "force-dynamic";

export default async function EmployeesPage() {
  await requireAdmin();
  const db = await createSupabase();
  let rows: Awaited<ReturnType<typeof loadEmployees>> = [];
  let failed = false;
  try {
    rows = await loadEmployees(db, istToday());
  } catch {
    failed = true;
  }
  return (
    <main className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold">Employees</h1>
      {failed ? (
        <p role="alert" className="text-sm font-medium text-destructive">
          Could not load officers.
        </p>
      ) : null}
      <EmployeeTable rows={rows} />
    </main>
  );
}
