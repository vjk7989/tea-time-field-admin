"use client";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

function Card({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("rounded-lg border border-border bg-card p-4 text-card-foreground", className)}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("mb-3 flex flex-col gap-1", className)} {...props} />;
}

function CardTitle({ className, ...props }: React.ComponentProps<"h3">) {
  return <h3 className={cn("text-[15px] font-semibold text-foreground", className)} {...props} />;
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn(className)} {...props} />;
}

const badgeVariants = cva(
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[13px] font-semibold",
  {
    variants: {
      variant: {
        default: "bg-muted text-muted-foreground",
        success: "bg-accent text-accent-foreground",
        pending: "bg-amber-soft text-amber",
        error: "bg-red-soft text-destructive",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

// Switch: own button[role=switch] (Radix Switch's SSR bubble input emits inline styles, which the CSP blocks).
// When `name` is given a sibling hidden input carries the value into forms.
type SwitchProps = Omit<React.ComponentProps<"button">, "onChange" | "value" | "defaultValue"> & {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  name?: string;
  value?: string;
};

function Switch({
  className,
  checked,
  defaultChecked = false,
  onCheckedChange,
  name,
  value = "on",
  onClick,
  disabled,
  ...props
}: SwitchProps) {
  const [inner, setInner] = React.useState(defaultChecked);
  const isChecked = checked ?? inner;
  const state = isChecked ? "checked" : "unchecked";
  const toggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(e);
    if (e.defaultPrevented) return;
    if (checked === undefined) setInner(!isChecked);
    onCheckedChange?.(!isChecked);
  };
  return (
    <>
      <button
        type="button"
        role="switch"
        aria-checked={isChecked}
        data-state={state}
        disabled={disabled}
        className={cn(
          "relative inline-flex h-11 w-14 shrink-0 cursor-pointer items-center rounded-full border border-input bg-muted px-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45 data-[state=checked]:border-primary data-[state=checked]:bg-primary",
          className,
        )}
        onClick={toggle}
        {...props}
      >
        <span
          data-state={state}
          className="pointer-events-none block size-8 rounded-full bg-background transition-transform data-[state=checked]:translate-x-[22px]"
        />
      </button>
      {name ? <input type="hidden" name={name} value={isChecked ? value : ""} disabled={disabled} /> : null}
    </>
  );
}

export { Card, CardHeader, CardTitle, CardContent, Badge, badgeVariants, Switch };
