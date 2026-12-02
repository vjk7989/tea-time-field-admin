import { TeaTimeMark } from "@/components/tea-time-mark";

// Placeholder home; the (admin) layout requires an admin session.
export default function HomePage() {
  return (
    <main className="flex min-h-dvh items-center justify-center gap-3 p-4">
      <TeaTimeMark size={40} />
      <h1 className="text-2xl font-bold text-foreground">Field Assist Admin</h1>
    </main>
  );
}
