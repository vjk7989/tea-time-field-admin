"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { clsx } from "clsx";
import type { ComponentPropsWithoutRef } from "react";

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

// Right-hand panel on desktop; bottom, full-width sheet at 600 px and below.
// max-[600px] compiles to width < 600px, so 600.98px keeps 600 px inclusive.
export function SheetContent({
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<typeof DialogPrimitive.Content>) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-foreground/50" />
      <DialogPrimitive.Content
        className={clsx(
          "fixed z-50 flex flex-col gap-4 overflow-y-auto border-border bg-card p-6 text-foreground shadow-lg focus-visible:outline-none",
          "inset-y-0 right-0 h-full w-full max-w-md border-l",
          "max-[600.98px]:inset-x-0 max-[600.98px]:bottom-0 max-[600.98px]:top-auto max-[600.98px]:h-auto max-[600.98px]:max-h-[90dvh] max-[600.98px]:max-w-none max-[600.98px]:rounded-t-lg max-[600.98px]:border-l-0 max-[600.98px]:border-t",
          className,
        )}
        {...props}
      >
        {children}
        <DialogPrimitive.Close
          aria-label="Close"
          className="absolute right-3 top-3 inline-flex size-11 items-center justify-center rounded-md text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-5" aria-hidden="true" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function SheetHeader({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return <div className={clsx("grid gap-1 pr-10", className)} {...props} />;
}

export function SheetTitle({ className, ...props }: ComponentPropsWithoutRef<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={clsx("text-lg font-semibold", className)} {...props} />;
}

export function SheetDescription({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description className={clsx("text-sm text-muted-foreground", className)} {...props} />;
}
