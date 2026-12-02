"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const ICONS: Record<string, string> = {
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  users: "M3 20c0-3.5 2.7-6 6-6s6 2.5 6 6M16 5a3.5 3.5 0 010 7M18 14c2 .7 3 2.6 3 5M12.5 8a3.5 3.5 0 11-7 0 3.5 3.5 0 017 0z",
  pin: "M12 21s7-6 7-11.5A7 7 0 005 9.5C5 15 12 21 12 21zM14.5 9.5a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0z",
  list: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
  clock: "M20.5 12a8.5 8.5 0 11-17 0 8.5 8.5 0 0117 0zM12 7.5V12l3 2",
  chart: "M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6",
};

export const LINKS = [
  { href: "/", label: "Overview", icon: "grid" },
  { href: "/employees", label: "Employees", icon: "users" },
  { href: "/routes", label: "Routes", icon: "pin" },
  { href: "/visits", label: "Visits", icon: "list" },
  { href: "/reports", label: "Daily reports", icon: "clock", slot: true },
  { href: "/analytics", label: "Analytics", icon: "chart" },
] as const;

/** Sidebar from 900 px, scrolling tab row below. `badge` fills the Daily reports slot. */
export function AdminNav({ badge }: { badge: ReactNode }) {
  const path = usePathname();
  return (
    <nav
      aria-label="Admin"
      className="flex flex-row gap-1 overflow-x-auto border-b border-border pb-2 min-[900px]:sticky min-[900px]:top-4 min-[900px]:flex-col min-[900px]:self-start min-[900px]:overflow-visible min-[900px]:border-b-0 min-[900px]:pb-0"
    >
      {LINKS.map((l) => {
        const current = l.href === "/" ? path === "/" : path === l.href || path.startsWith(`${l.href}/`);
        return (
          <Link
            key={l.href}
            href={l.href}
            aria-current={current ? "page" : undefined}
            className="flex min-h-11 items-center gap-2.5 whitespace-nowrap rounded-md px-3.5 font-medium text-muted-foreground outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-secondary aria-[current=page]:font-semibold aria-[current=page]:text-brand-deep"
          >
            <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={ICONS[l.icon]} />
            </svg>
            {l.label}
            {"slot" in l ? badge : null}
          </Link>
        );
      })}
    </nav>
  );
}
