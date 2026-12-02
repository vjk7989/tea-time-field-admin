import "server-only";
import { cookies } from "next/headers";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

export const AUTH_COOKIE = "__Host-fa-auth";

const FORCED = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

/** `cookieOptions` for createServerClient (§2.2). */
export const authCookieOptions = { name: AUTH_COOKIE, ...FORCED };

/** Forces the §2.2 attributes onto whatever the library asks for; `__Host-` forbids a Domain. */
export function forceCookieOptions(options: CookieOptions = {}): CookieOptions {
  const out: CookieOptions = { ...options, ...FORCED };
  delete out.domain;
  return out;
}

export async function createSupabase(): Promise<SupabaseClient> {
  const store = await cookies();
  const e = env();
  return createServerClient(e.SUPABASE_URL, e.SUPABASE_ANON_KEY, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll: () => store.getAll(),
      setAll(list) {
        try {
          for (const { name, value, options } of list) store.set(name, value, forceCookieOptions(options));
        } catch {
          // Server Component render: cookies are read-only there; middleware refreshes them.
        }
      },
    },
  });
}

/** Deletes every auth cookie chunk (Server Actions and Route Handlers only). */
export async function clearAuthCookies(): Promise<void> {
  const store = await cookies();
  for (const c of store.getAll()) if (c.name.startsWith(AUTH_COOKIE)) store.delete({ name: c.name, ...FORCED });
}
