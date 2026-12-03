import { Badge, Card } from "@/components/ui/card";
import { createSupabase } from "@/lib/supabase/server";
import { OfficerForm } from "./officer-form";
import { OfficerRowActions } from "./officer-row-actions";

type Officer = { id: string; username: string; full_name: string; hq: string | null; active: boolean };

export default async function EmployeesPage() {
  const db = await createSupabase();
  const { data, error } = await db.from("profiles").select("id,username,full_name,hq,active").eq("role", "officer").order("full_name");
  const officers = (data ?? []) as Officer[];
  return (
    <main className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold">Employees</h1>
      <OfficerForm />
      {error ? (
        <p role="alert" className="text-sm font-medium text-destructive">
          Could not load officers.
        </p>
      ) : null}
      <ul className="flex flex-col gap-3" aria-label="Officers">
        {officers.map((o) => (
          <li key={o.id}>
            <Card className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-semibold">{o.full_name}</span>
                <span className="text-muted-foreground">{o.username}</span>
                {o.hq ? <span className="text-muted-foreground">{o.hq}</span> : null}
                <Badge variant={o.active ? "success" : "default"}>{o.active ? "Active" : "Inactive"}</Badge>
              </div>
              <OfficerRowActions id={o.id} username={o.username} active={o.active} />
            </Card>
          </li>
        ))}
      </ul>
    </main>
  );
}
