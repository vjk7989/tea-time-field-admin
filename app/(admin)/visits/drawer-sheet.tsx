"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";

// react-remove-scroll (Radix scroll lock) injects a <style> and takes its nonce from webpack's `__webpack_nonce__`.
declare let __webpack_nonce__: string | undefined;

/** Puts the page's CSP nonce (read from a server-rendered script tag, not echoed anywhere new) where the scroll lock looks. */
function adoptNonce() {
  if (typeof document === "undefined" || __webpack_nonce__) return;
  const n = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
  if (n) __webpack_nonce__ = n;
}

/** Focuses the list row's link once the list is back (retries for ~1 s while the route transition settles). */
function focusRow(id: string, tries = 60) {
  const el = document.querySelector<HTMLElement>(`[data-visit-id="${id}"]`);
  if (el) el.focus();
  else if (tries > 0) requestAnimationFrame(() => focusRow(id, tries - 1));
}

/** Side Sheet at desktop widths, full-screen at 600 px and below; closing goes back to the list. */
export function DrawerSheet({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const router = useRouter();
  adoptNonce();
  return (
    <Sheet open onOpenChange={(open) => !open && router.back()}>
      <SheetContent
        aria-describedby={undefined}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          requestAnimationFrame(() => focusRow(id));
        }}
        className="min-[601px]:max-w-xl max-[600.98px]:top-0! max-[600.98px]:h-dvh! max-[600.98px]:max-h-dvh! max-[600.98px]:rounded-none!"
      >
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        {children}
      </SheetContent>
    </Sheet>
  );
}
