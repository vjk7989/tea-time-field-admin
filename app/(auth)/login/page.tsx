import { safeNext, MSG_REFUSED } from "@/lib/auth";
import { TeaTimeMark } from "@/components/tea-time-mark";
import { LoginForm } from "./login-form";

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const e = typeof q.e === "string" ? q.e : "";
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[420px] flex-col justify-center gap-6 p-5">
      <div className="flex flex-col items-center gap-1.5 text-center">
        <TeaTimeMark size={80} />
        <p className="text-[32px] font-bold leading-tight">
          <span className="text-brand-red">TEA</span> <span className="text-brand-deep">TIME</span>
        </p>
        <p className="text-sm font-medium text-muted-foreground">Field Assist</p>
        <h1 className="mt-6 text-2xl font-bold text-foreground">Sign in</h1>
        <p className="text-muted-foreground">Admin console for Tea Time</p>
      </div>
      <LoginForm next={safeNext(q.next)} notice={e === "role" || e === "inactive" ? MSG_REFUSED : undefined} />
      <p className="text-center text-[13px] text-muted-foreground">Admin accounts are created by the system owner.</p>
    </main>
  );
}
