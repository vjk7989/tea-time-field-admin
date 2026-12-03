"use server";

import { assertSameOrigin, requireAdmin } from "@/lib/auth";
import { isReportId, panelFrom, type PanelData } from "@/lib/reports";
import { createSupabase } from "@/lib/supabase/server";

export type OpenResult = { ok: true; panel: PanelData } | { ok: false; error: string };

/** Marks the report read (once) and returns the panel data. Next's built-in Origin check guards the call. */
export async function openReport(id: string): Promise<OpenResult> {
  await requireAdmin();
  await assertSameOrigin();
  if (!isReportId(id)) return { ok: false, error: "That report id is not valid." };
  const db = await createSupabase();
  const { data, error } = await db.rpc("mark_report_read", { p_id: id.toLowerCase() });
  if (error) return { ok: false, error: error.message === "not_found" ? "That report no longer exists." : "Could not open the report. Please try again." };
  const panel = panelFrom(data);
  return panel ? { ok: true, panel } : { ok: false, error: "Could not open the report. Please try again." };
}
