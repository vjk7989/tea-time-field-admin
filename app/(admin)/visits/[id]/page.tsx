import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { createSupabase } from "@/lib/supabase/server";
import { loadVisit } from "@/lib/visits";
import { VisitBody } from "../visit-detail";

export const dynamic = "force-dynamic";

export default async function VisitPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const v = await loadVisit(await createSupabase(), (await params).id);
  if (!v) notFound();
  return (
    <main className="flex max-w-xl flex-col gap-4">
      <h1 className="text-2xl font-bold">{v.shop}</h1>
      <VisitBody v={v} />
    </main>
  );
}
