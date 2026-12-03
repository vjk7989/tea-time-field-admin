import { LiveMap } from "@/components/live-map";
import { loadLive } from "@/lib/live";
import { createSupabase } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function OverviewPage() {
  const initial = await loadLive(await createSupabase());
  return (
    <main className="flex flex-col gap-4">
      <h1 className="text-2xl font-bold">Overview</h1>
      <LiveMap initial={initial} />
    </main>
  );
}
