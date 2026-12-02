"use client";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto max-w-md p-6">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="mt-2 text-sm">Please try again.{error.digest ? ` Reference: ${error.digest}` : ""}</p>
      <button type="button" onClick={reset} className="mt-4 rounded-md border px-4 py-2">
        Try again
      </button>
    </main>
  );
}
