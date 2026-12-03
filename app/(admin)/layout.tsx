import { AssistantPanel } from "@/components/assistant-panel";
import { TeaTimeMark } from "@/components/tea-time-mark";
import { UnreadBadge } from "@/components/unread-badge";
import { requireAdmin } from "@/lib/auth";
import { assistantEnabled } from "@/lib/env";
import { logout } from "../(auth)/login/actions";
import { AdminNav } from "./admin-nav";

export default async function AdminLayout({ children, drawer }: { children: React.ReactNode; drawer: React.ReactNode }) {
  await requireAdmin();
  return (
    <div data-slot="sidebar-shell" className="mx-auto grid min-h-dvh max-w-[1600px] gap-4 p-3 min-[900px]:grid-cols-[220px_minmax(0,1fr)] min-[900px]:p-4">
      <aside aria-label="Sidebar" className="flex flex-col gap-3 min-[900px]:sticky min-[900px]:top-4 min-[900px]:self-start">
        <div className="hidden items-center gap-2 px-3.5 pb-3 min-[900px]:flex">
          <TeaTimeMark size={32} />
          <span className="text-base font-semibold">Field Assist</span>
        </div>
        <AdminNav badge={<UnreadBadge />} />
        <form action={logout} className="min-[900px]:mt-2">
          <button type="submit" className="min-h-11 w-full rounded-md px-3.5 text-left font-medium text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
            Sign out
          </button>
        </form>
      </aside>
      <div>
        {children}
        {assistantEnabled() && (
          <>
            {/* Bottom room for the floating button; rendered here so nothing shifts when the lazy chunk arrives. */}
            <div aria-hidden="true" className="h-20" />
            <AssistantPanel />
          </>
        )}
      </div>
      {drawer}
    </div>
  );
}
