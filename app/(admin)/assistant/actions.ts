"use server";

import { notFound } from "next/navigation";
import { z } from "zod";
import { assertSameOrigin, requireAdmin } from "@/lib/auth";
import { answer, type Reply } from "@/lib/assistant";
import { assistantEnabled } from "@/lib/env";
import { istToday } from "@/lib/ist";
import { RateLimiter } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";

export type ChatState = { reply?: Reply; error?: string } | null;

const limiter = new RateLimiter(20, 60_000);
// A message of only control characters (newline and tab aside) counts as empty; the text itself is passed on as typed, trimmed.
const input = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v.replace(/(?![\n\t])\p{Cc}/gu, "").trim().length >= 1);

/** `session_id` of the access token the server just verified (requireAdmin calls getUser); never read from the client. */
async function sessionKey(adminId: string, db: Awaited<ReturnType<typeof createSupabase>>): Promise<string> {
  const { data } = await db.auth.getSession();
  try {
    const payload = JSON.parse(Buffer.from((data.session?.access_token ?? "").split(".")[1] ?? "", "base64url").toString("utf8")) as { session_id?: unknown };
    if (typeof payload.session_id === "string" && payload.session_id) return `${adminId}:${payload.session_id}`;
  } catch {
    // fall through to the per-admin key
  }
  return `${adminId}:-`;
}

export async function sendMessage(_prev: ChatState, fd: FormData): Promise<ChatState> {
  const admin = await requireAdmin();
  await assertSameOrigin();
  if (!assistantEnabled()) notFound();
  if (!limiter.hit(admin.id).ok) return { error: "Too many messages. Wait a minute and try again." };
  const parsed = input.safeParse(fd.get("message"));
  if (!parsed.success) return { error: "Enter a message of 1 to 500 characters." };
  const db = await createSupabase();
  return { reply: await answer(parsed.data, await sessionKey(admin.id, db), { db, today: istToday() }) };
}
