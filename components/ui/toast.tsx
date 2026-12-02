"use client";

import { useSyncExternalStore } from "react";
import { clsx } from "clsx";

export type ToastItem = { id: number; message: string; variant: "default" | "error" };

export const TOAST_MS = 5000;

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(next: ToastItem[]) {
  items = next;
  listeners.forEach((l) => l());
}

const timers = new Map<number, ReturnType<typeof setTimeout>>();

function dismiss(id: number) {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
  if (!items.some((t) => t.id === id)) return;
  emit(items.filter((t) => t.id !== id));
}

// Own store instead of sonner: no runtime style element (nonce CSP).
export function toast(message: string, variant: ToastItem["variant"] = "default"): number {
  const id = nextId++;
  emit([...items, { id, message, variant }]);
  timers.set(id, setTimeout(() => dismiss(id), TOAST_MS));
  return id;
}
toast.dismiss = dismiss;

export function getToasts(): ToastItem[] {
  return items;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

const none: ToastItem[] = [];

export function Toaster() {
  const list = useSyncExternalStore(subscribe, getToasts, () => none);
  return (
    <div
      aria-live="polite"
      role="status"
      className="pointer-events-none fixed inset-x-0 bottom-4 z-[100] mx-auto flex w-full max-w-sm flex-col gap-2 px-4"
    >
      {list.map((t) => (
        <div
          key={t.id}
          className={clsx(
            "pointer-events-auto rounded-md border px-4 py-3 text-sm shadow-lg",
            t.variant === "error"
              ? "border-destructive bg-destructive text-primary-foreground"
              : "border-border bg-card text-foreground",
          )}
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
