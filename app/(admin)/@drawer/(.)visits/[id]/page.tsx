import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { createSupabase } from "@/lib/supabase/server";
import { loadVisit } from "@/lib/visits";
import { DrawerSheet } from "../../../visits/drawer-sheet";
import { VisitBody } from "../../../visits/visit-detail";

export const dynamic = "force-dynamic";

export default async function VisitDrawer({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const v = await loadVisit(await createSupabase(), (await params).id);
  if (!v) notFound();
  return (
    <DrawerSheet id={v.id} title={v.shop}>
      <VisitBody v={v} />
    </DrawerSheet>
  );
}
