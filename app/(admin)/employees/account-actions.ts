"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertSameOrigin, requireAdmin, type Admin } from "@/lib/auth";
import { RateLimiter, log } from "@/lib/security";
import { adminAuth } from "@/lib/supabase/admin";
import { createSupabase } from "@/lib/supabase/server";

export type FormState = { ok: true; message: string } | { ok: false; error: string } | null;

const EMAIL_DOMAIN = "users.field-assist.internal"; // ADR-003
const USERNAME_RE = /^[a-z0-9_.]{3,30}$/; // same as login
const BAN_FOREVER = "876000h";
const MSG_NOT_FOUND = "Not found";
const MSG_FAILED = "Something went wrong. Please try again.";
const MSG_UNBAN_FAILED = "Password changed, but the account could not be re-enabled. Use Reactivate.";
const MSG_PASSWORD = "Password must be 10 to 72 characters.";

const createLimiter = new RateLimiter(10, 60_000);
const resetLimiter = new RateLimiter(10, 60_000);

const fail = (error: string): FormState => ({ ok: false, error });
const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === "string" ? v : "";
};
// bcrypt ignores bytes past 72, so the limit applies to bytes as well as characters.
const passwordOk = (p: string) => p.length >= 10 && p.length <= 72 && Buffer.byteLength(p) <= 72;

const createSchema = z.object({
  full_name: z.string().trim().min(1).max(80),
  username: z.string().trim().toLowerCase().regex(USERNAME_RE),
  hq: z.string().trim().max(60),
});

export async function createOfficer(_prev: FormState, fd: FormData): Promise<FormState> {
  const admin = await requireAdmin();
  await assertSameOrigin();
  const parsed = createSchema.safeParse({ full_name: text(fd, "full_name"), username: text(fd, "username"), hq: text(fd, "hq") });
  if (!parsed.success) {
    const f = parsed.error.issues[0]?.path[0];
    return fail(
      f === "full_name" ? "Enter a name of 1 to 80 characters." : f === "username" ? "Username must be 3 to 30 characters: a-z, 0-9, _ or ." : "HQ can be at most 60 characters.",
    );
  }
  const password = text(fd, "password");
  if (!passwordOk(password)) return fail(MSG_PASSWORD);
  if (!createLimiter.hit(admin.id).ok) return fail("Too many new officers. Try again in a minute.");

  const { username, full_name, hq } = parsed.data;
  try {
    const { error } = await adminAuth().auth.admin.createUser({
      email: `${username}@${EMAIL_DOMAIN}`,
      password,
      email_confirm: true,
      user_metadata: { username, full_name, hq },
      app_metadata: { role: "officer" },
    });
    if (error) {
      log("warn", "officer_create_failed", { action: "create_officer", status: error.status });
      return fail(error.code === "email_exists" ? "Username already taken" : MSG_FAILED);
    }
  } catch {
    return fail(MSG_FAILED);
  }
  log("info", "officer_created", { action: "create_officer" });
  revalidatePath("/employees");
  return { ok: true, message: `Officer ${username} created.` };
}

/** The admin's DB client when `id` is an existing officer; null (Not found) for a non-UUID, self, an admin or an unknown id. */
async function officerTarget(admin: Admin, id: string) {
  if (!z.uuid().safeParse(id).success || id === admin.id) return null;
  const db = await createSupabase();
  const { data, error } = await db.from("profiles").select("id").eq("id", id).eq("role", "officer").maybeSingle();
  return error || !data ? null : db;
}

export async function setOfficerActive(officerId: string, active: boolean): Promise<FormState> {
  const admin = await requireAdmin();
  await assertSameOrigin();
  const id = String(officerId);
  const want = active === true;
  const db = await officerTarget(admin, id);
  if (!db) return fail(MSG_NOT_FOUND);
  const setActive = async (v: boolean) => (await db.rpc("set_officer_active", { p_id: id, p_active: v })).error;
  const rpcErr = await setActive(want);
  if (rpcErr) return fail(rpcErr.message === "not_found" ? MSG_NOT_FOUND : MSG_FAILED);
  const ban = async (v: boolean) => {
    try {
      return !(await adminAuth().auth.admin.updateUserById(id, { ban_duration: v ? "none" : BAN_FOREVER })).error;
    } catch {
      return false;
    }
  };
  let banned = await ban(want);
  if (banned) {
    // Reconcile: a concurrent request for this officer may have flipped the profile while our ban call was in
    // flight (also covers several Cloud Run instances). The profile wins, so re-apply the matching ban state.
    const { data } = await db.from("profiles").select("active").eq("id", id).maybeSingle();
    if (data && typeof data.active === "boolean" && data.active !== want) banned = await ban(data.active);
  }
  if (!banned) {
    await setActive(!want).catch(() => undefined); // compensate: put the profile back
    log("error", "officer_ban_failed", { action: "set_officer_active" });
    return fail(MSG_FAILED);
  }
  log("info", "officer_active_changed", { action: "set_officer_active" });
  revalidatePath("/employees");
  return { ok: true, message: want ? "Officer reactivated." : "Officer deactivated." };
}

export async function resetPassword(officerId: string, fd: FormData): Promise<FormState> {
  const admin = await requireAdmin();
  await assertSameOrigin();
  const id = String(officerId);
  const db = await officerTarget(admin, id);
  if (!db) return fail(MSG_NOT_FOUND);
  const password = text(fd, "password");
  if (!passwordOk(password)) return fail(MSG_PASSWORD);
  if (!resetLimiter.hit(admin.id).ok) return fail("Too many password resets. Try again in a minute.");
  try {
    const { error } = await adminAuth().auth.admin.updateUserById(id, { password });
    if (error) return fail(MSG_FAILED);
    // Sign the officer out everywhere: ban, then restore the state the profile says (a deactivated officer stays banned).
    const { data } = await db.from("profiles").select("active").eq("id", id).maybeSingle();
    if ((await adminAuth().auth.admin.updateUserById(id, { ban_duration: BAN_FOREVER })).error) return fail(MSG_FAILED);
    const restore = () => adminAuth().auth.admin.updateUserById(id, { ban_duration: data?.active === false ? BAN_FOREVER : "none" });
    if ((await restore()).error && (await restore()).error) return fail(MSG_UNBAN_FAILED);
  } catch {
    return fail(MSG_FAILED);
  }
  log("info", "officer_password_reset", { action: "reset_password" });
  return { ok: true, message: "Password updated." };
}
