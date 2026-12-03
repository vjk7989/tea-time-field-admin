"use client";

import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { createOfficer, type FormState } from "./account-actions";

const EMPTY = { full_name: "", hq: "", username: "" };

export function OfficerForm() {
  const [values, setValues] = useState(EMPTY); // the password is never held in state
  const [state, action, pending] = useActionState<FormState, FormData>(async (prev, fd) => {
    const r = await createOfficer(prev, fd);
    if (r?.ok) setValues(EMPTY);
    return r;
  }, null);
  const bind = (k: keyof typeof EMPTY) => ({
    name: k,
    value: values[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [k]: e.target.value }),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>New officer</CardTitle>
      </CardHeader>
      <form action={action} className="flex flex-col gap-4">
        <div className="grid gap-4 min-[900px]:grid-cols-2">
          <div>
            <Label htmlFor="n-name">Full name</Label>
            <Input id="n-name" {...bind("full_name")} placeholder="e.g. Rahul Hegde" maxLength={80} required />
          </div>
          <div>
            <Label htmlFor="n-hq">HQ</Label>
            <Input id="n-hq" {...bind("hq")} placeholder="Bengaluru" maxLength={60} />
          </div>
          <div>
            <Label htmlFor="n-user">Username</Label>
            <Input id="n-user" {...bind("username")} placeholder="rahul.h" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" required />
          </div>
          <div>
            <Label htmlFor="n-pass">Temporary password</Label>
            <Input id="n-pass" name="password" type="password" autoComplete="new-password" minLength={10} maxLength={72} required />
          </div>
        </div>
        {state ? (
          <p role={state.ok ? "status" : "alert"} className={state.ok ? "text-sm font-medium text-accent-foreground" : "text-sm font-medium text-destructive"}>
            {state.ok ? state.message : state.error}
          </p>
        ) : null}
        <div>
          <Button type="submit" disabled={pending}>
            Create
          </Button>
        </div>
      </form>
    </Card>
  );
}
