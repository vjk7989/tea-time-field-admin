import { unreadCount } from "@/lib/reports";
import { createSupabase } from "@/lib/supabase/server";

/** Unread daily reports for today and yesterday. Renders nothing when there are none or the RPC fails. */
export async function UnreadBadge() {
  const n = await unreadCount(await createSupabase()).catch(() => 0);
  if (n <= 0) return null;
  return (
    <span className="ml-auto inline-flex min-w-6 items-center justify-center rounded-full bg-primary px-2 text-xs font-semibold text-primary-foreground">
      {n}
      <span className="sr-only"> unread {n === 1 ? "report" : "reports"}</span>
    </span>
  );
}
