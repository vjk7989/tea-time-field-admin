"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { resetPassword, setOfficerActive, type FormState } from "./account-actions";

export function OfficerRowActions({ id, username, active }: { id: string; username: string; active: boolean }) {
  const [msg, setMsg] = useState<FormState>(null);
  const [pending, start] = useTransition();
  const run = (f: () => Promise<FormState>) => {
    if (pending) return; // aria-disabled buttons still receive activation
    start(async () => {
      try {
        setMsg(await f());
      } catch {
        setMsg({ ok: false, error: "Couldn't reach the server, try again" });
      }
    });
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <Button variant={active ? "outline" : "default"} size="sm" aria-disabled={pending || undefined} onClick={() => run(() => setOfficerActive(id, !active))}>
          {active ? "Deactivate" : "Reactivate"}
          <span className="sr-only"> {username}</span>
        </Button>
        <form className="flex flex-wrap items-end gap-2" action={(fd) => run(() => resetPassword(id, fd))}>
          <div>
            <Label htmlFor={`pw-${id}`}>New password for {username}</Label>
            <Input id={`pw-${id}`} name="password" type="password" autoComplete="new-password" minLength={10} maxLength={72} required className="min-h-11 sm:w-56" />
          </div>
          <Button type="submit" variant="outline" size="sm" aria-disabled={pending || undefined}>
            Reset password
          </Button>
        </form>
      </div>
      {msg ? (
        <p role={msg.ok ? "status" : "alert"} className={msg.ok ? "text-sm font-medium text-accent-foreground" : "text-sm font-medium text-destructive"}>
          {msg.ok ? msg.message : msg.error}
        </p>
      ) : null}
    </div>
  );
}
