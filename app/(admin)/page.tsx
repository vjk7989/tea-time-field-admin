import { TeaTimeMark } from "@/components/tea-time-mark";

// Placeholder home so the app builds; T1.5b replaces it with the login redirect.
export default function HomePage() {
  return (
    <main className="flex min-h-dvh items-center justify-center gap-3 p-4">
      <TeaTimeMark size={40} />
      <h1 className="text-2xl font-bold text-foreground">Field Assist Admin</h1>
    </main>
  );
}
