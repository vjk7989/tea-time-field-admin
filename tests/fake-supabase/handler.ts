// Fake Supabase (GoTrue + PostgREST + Storage) for Vitest and Playwright.
// Erasable TypeScript only (no enums, namespaces or parameter properties) so that
// `node` runs it directly with type stripping. No relative imports for the same reason.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export type Row = Record<string, unknown>;
export type FakeUser = {
  id: string;
  email: string;
  password: string;
  app_metadata: Record<string, unknown>;
  user_metadata: Record<string, unknown>;
  banned?: boolean;
};
export type StoredObject = { contentType: string; size: number; data: string };
export type FakeState = {
  users: FakeUser[];
  tables: Record<string, Row[]>;
  /** key: `<bucket>/<path>` */
  storage: Record<string, StoredObject>;
  /** session id -> user id and current refresh token */
  sessions: Record<string, { userId: string; refresh: string }>;
};
export type Call = {
  method: string;
  path: string;
  search: string;
  apikey: string | null;
  authorization: string | null;
  body: unknown;
};
export type Failure = { status: number } | { timeout: true };
export type RpcHandler = (args: Record<string, unknown>, ctx: { user: FakeUser | null; role: string }) => unknown;

const TOKEN_TTL_S = 3600;
/** The app's SUPABASE_SERVICE_ROLE_KEY in e2e. The ONLY credential the fake treats as service_role. */
export const FAKE_SERVICE_KEY = "canary-service-key";
/** The app's SUPABASE_ANON_KEY in e2e. Every endpoint needs an apikey of this or the service key. */
export const FAKE_ANON_KEY = "canary-anon-key";
const JWT_SECRET = "fake-jwt-secret";
const sign = (data: string) => createHmac("sha256", JWT_SECRET).update(data).digest("base64url");
const safeDecode = (s: string): string | null => {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
};
const lc = (v: unknown) => String(v).toLowerCase();
const MAX_SIGN_EXPIRES_S = 600;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const empty = (status: number) => new Response(null, { status });

export function emptyState(): FakeState {
  return { users: [], tables: {}, storage: {}, sessions: {} };
}

/** Row-level security stand-in: rows failing the policy are invisible; inserts of them get 42501. */
export type Policy = (row: Row, ctx: { user: FakeUser; role: string }) => boolean;
export type FakeOptions = Partial<FakeState> & {
  /** Overrides FAKE_ANON_KEY as the accepted anon apikey. The service key is always accepted. */
  anonKey?: string;
  /** Per-table policies, applied to authenticated (non-service) users. Tables without one are unrestricted. */
  policies?: Record<string, Policy>;
};

/** Admins (app_metadata.role = admin) see all; others see rows whose `column` is their own id. */
export const ownerPolicy =
  (column: string): Policy =>
  (row, { user }) =>
    user.app_metadata.role === "admin" || row[column] === user.id;

export function createFake(options: FakeOptions = {}) {
  const { anonKey = FAKE_ANON_KEY, policies = {}, ...initial } = options;
  const state: FakeState = { ...emptyState(), ...structuredClone(initial) };
  const calls: Call[] = [];
  const rpcs = new Map<string, RpcHandler>();
  const anonRpcs = new Set<string>();
  const failures: { prefix: string; failure: Failure }[] = [];
  let now = () => Date.now();

  const publicUser = (u: FakeUser) => ({
    id: u.id,
    aud: "authenticated",
    role: "authenticated",
    email: u.email,
    app_metadata: u.app_metadata,
    user_metadata: u.user_metadata,
    created_at: "2026-01-01T00:00:00Z",
  });

  function tokenFor(user: FakeUser | string, opts: { sessionId?: string; expiresInS?: number; role?: string } = {}) {
    const u = typeof user === "string" ? state.users.find((x) => x.id === user || x.email === lc(user)) : user;
    if (!u) throw new Error(`fake: unknown user ${String(user)}`);
    const iat = Math.floor(now() / 1000);
    const payload = {
      sub: u.id,
      aud: "authenticated",
      role: opts.role ?? "authenticated",
      email: u.email,
      iat,
      exp: iat + (opts.expiresInS ?? TOKEN_TTL_S),
      session_id: opts.sessionId ?? "no-session",
      app_metadata: u.app_metadata,
    };
    const head = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(payload)}`;
    return `${head}.${sign(head)}`;
  }

  function addUser(input: {
    email: string;
    password: string;
    id?: string;
    role?: string;
    app_metadata?: Record<string, unknown>;
    user_metadata?: Record<string, unknown>;
  }): FakeUser {
    const user: FakeUser = {
      id: input.id ?? randomUUID(),
      email: lc(input.email),
      password: input.password,
      app_metadata: { ...(input.role ? { role: input.role } : {}), ...input.app_metadata },
      user_metadata: input.user_metadata ?? {},
    };
    state.users.push(user);
    return user;
  }

  function newSession(user: FakeUser) {
    const sid = randomUUID();
    const refresh = randomUUID();
    state.sessions[sid] = { userId: user.id, refresh };
    const access = tokenFor(user, { sessionId: sid });
    return {
      access_token: access,
      token_type: "bearer",
      expires_in: TOKEN_TTL_S,
      expires_at: Math.floor(now() / 1000) + TOKEN_TTL_S,
      refresh_token: refresh,
      user: publicUser(user),
    };
  }

  type Auth = { user: FakeUser | null; role: string; sessionId: string };
  function authenticate(req: Request): Auth | Response {
    const header = req.headers.get("authorization") ?? "";
    const raw = /^Bearer (.+)$/.exec(header)?.[1];
    const bad = (message: string) => json(401, { code: "PGRST301", message });
    if (!raw) return bad("Missing bearer token");
    if (raw === FAKE_SERVICE_KEY) return { user: null, role: "service_role", sessionId: "" };
    // Never trust a JWT payload's role: only a validly signed token for a stored user counts.
    const parts = raw.split(".");
    if (parts.length !== 3) return bad("Invalid JWT");
    const want = Buffer.from(sign(`${parts[0]}.${parts[1]}`));
    const got = Buffer.from(parts[2] ?? "");
    if (want.length !== got.length || !timingSafeEqual(want, got)) return bad("Invalid JWT");
    let p: { sub?: string; exp?: number; role?: string; session_id?: string };
    try {
      p = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    } catch {
      return bad("Invalid JWT");
    }
    if (typeof p.exp !== "number" || p.exp * 1000 <= now()) return bad("JWT expired");
    const user = state.users.find((u) => u.id === p.sub) ?? null;
    if (!user) return bad("Unknown user");
    const sessionId = p.session_id ?? "";
    // Tokens minted by tokenFor() without a session are always live; real sessions can be revoked.
    if (sessionId !== "no-session" && !state.sessions[sessionId]) {
      return json(403, { code: 403, error_code: "session_not_found", msg: "Session from session_id claim in JWT does not exist" });
    }
    return { user, role: "authenticated", sessionId };
  }

  async function bodyJson(req: Request): Promise<Record<string, unknown>> {
    const text = await req.clone().text();
    if (!text) return {};
    try {
      const v = JSON.parse(text);
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  // ---- GoTrue -------------------------------------------------------------------------------
  async function auth(req: Request, url: URL, sub: string): Promise<Response> {
    const authErr = (code: string, msg: string, status = 400) => json(status, { code: status, error_code: code, msg });
    if (sub === "token" && req.method === "POST") {
      const grant = url.searchParams.get("grant_type");
      const b = await bodyJson(req);
      if (grant === "password") {
        const user = state.users.find((u) => typeof b.email === "string" && lc(u.email) === lc(b.email) && u.password === b.password);
        if (!user) return authErr("invalid_credentials", "Invalid login credentials");
        if (user.banned) return authErr("user_banned", "User is banned");
        return json(200, newSession(user));
      }
      if (grant === "refresh_token") {
        const entry = Object.entries(state.sessions).find(([, s]) => s.refresh === b.refresh_token);
        const user = entry && state.users.find((u) => u.id === entry[1].userId);
        if (!entry || !user) return authErr("refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
        if (user.banned) return authErr("user_banned", "User is banned");
        const refresh = randomUUID();
        entry[1].refresh = refresh;
        const access = tokenFor(user, { sessionId: entry[0] });
        return json(200, {
          access_token: access,
          token_type: "bearer",
          expires_in: TOKEN_TTL_S,
          expires_at: Math.floor(now() / 1000) + TOKEN_TTL_S,
          refresh_token: refresh,
          user: publicUser(user),
        });
      }
      return authErr("validation_failed", "unsupported grant_type");
    }
    if (sub === "logout" && req.method === "POST") {
      const a = authenticate(req);
      if (a instanceof Response) return a;
      delete state.sessions[a.sessionId];
      return empty(204);
    }
    if (sub === "user" && req.method === "GET") {
      const a = authenticate(req);
      if (a instanceof Response) return a;
      return a.user ? json(200, publicUser(a.user)) : json(403, { code: 403, error_code: "bad_jwt", msg: "no user" });
    }
    if (sub.startsWith("admin/users")) {
      const a = authenticate(req);
      if (a instanceof Response) return a;
      if (a.role !== "service_role") return authErr("not_admin", "User not allowed", 403);
      const b = await bodyJson(req);
      if (sub === "admin/users" && req.method === "POST") {
        if (typeof b.email !== "string" || !b.email.trim()) return authErr("validation_failed", "email is required", 422);
        if (typeof b.password !== "string" || !b.password) return authErr("validation_failed", "password is required", 422);
        if (state.users.some((u) => lc(u.email) === lc(b.email))) return authErr("email_exists", "A user with this email address has already been registered", 422);
        const u = addUser({
          email: b.email,
          password: b.password,
          app_metadata: (b.app_metadata as Record<string, unknown>) ?? {},
          user_metadata: (b.user_metadata as Record<string, unknown>) ?? {},
        });
        // Stand-in for the handle_new_user trigger (001): a profile per user created with a username.
        const um = u.user_metadata;
        if (typeof um.username === "string") {
          (state.tables.profiles ??= []).push({
            id: u.id,
            username: um.username,
            full_name: um.full_name ?? "",
            role: u.app_metadata.role === "admin" ? "admin" : "officer",
            hq: um.hq || null,
            active: true,
          });
        }
        return json(200, publicUser(u));
      }
      const id = sub.split("/")[2];
      if (id && req.method === "PUT") {
        const u = state.users.find((x) => x.id === id);
        if (!u) return authErr("user_not_found", "User not found", 404);
        if (typeof b.password === "string") u.password = b.password;
        if (typeof b.email === "string") {
          if (state.users.some((x) => x !== u && lc(x.email) === lc(b.email))) return authErr("email_exists", "A user with this email address has already been registered", 422);
          u.email = lc(b.email);
        }
        if (b.app_metadata) u.app_metadata = { ...u.app_metadata, ...(b.app_metadata as object) };
        if (b.user_metadata) u.user_metadata = { ...u.user_metadata, ...(b.user_metadata as object) };
        if (b.ban_duration !== undefined) u.banned = b.ban_duration !== "none";
        return json(200, publicUser(u));
      }
    }
    return json(404, { code: 404, error_code: "not_found", msg: "not found" });
  }

  // ---- PostgREST ----------------------------------------------------------------------------
  // Splits `a,b,"c,d"` honouring double quotes (supabase-js quotes `in` values that need it).
  function splitList(s: string): string[] {
    const out: string[] = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i] as string;
      if (c === '"') q = !q;
      else if (c === "\\" && q && i + 1 < s.length) cur += s[++i];
      else if (c === "," && !q) {
        out.push(cur);
        cur = "";
      } else cur += c;
    }
    out.push(cur);
    return out;
  }
  const cmp = (a: unknown, b: string): number => {
    const na = Number(a);
    return typeof a !== "string" && !Number.isNaN(na) && b.trim() !== "" && !Number.isNaN(Number(b))
      ? na - Number(b)
      : String(a) < b
        ? -1
        : String(a) > b
          ? 1
          : 0;
  };
  function matches(row: Row, col: string, expr: string): boolean {
    const neg = expr.startsWith("not.");
    const e = neg ? expr.slice(4) : expr;
    const dot = e.indexOf(".");
    const op = e.slice(0, dot);
    const val = e.slice(dot + 1);
    const v = row[col];
    let r: boolean;
    switch (op) {
      case "eq": r = v !== null && v !== undefined && String(v) === val; break;
      case "neq": r = v === null || v === undefined || String(v) !== val; break;
      case "gt": r = v != null && cmp(v, val) > 0; break;
      case "gte": r = v != null && cmp(v, val) >= 0; break;
      case "lt": r = v != null && cmp(v, val) < 0; break;
      case "lte": r = v != null && cmp(v, val) <= 0; break;
      case "in": r = v != null && splitList(val.replace(/^\(|\)$/g, "")).includes(String(v)); break;
      case "is": r = val === "null" ? v == null : v === (val === "true"); break;
      default: throw new Error(`fake: unsupported filter ${op}`);
    }
    return neg ? !r : r;
  }
  const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);
  function filterRows(rows: Row[], url: URL): Row[] {
    let out = rows;
    for (const [k, v] of url.searchParams) {
      if (RESERVED.has(k)) continue;
      out = out.filter((r) => matches(r, k, v));
    }
    return out;
  }
  function project(rows: Row[], select: string | null): Row[] {
    if (!select || select === "*") return rows;
    const cols = splitList(select).map((c) => c.trim());
    if (cols.includes("*")) return rows;
    return rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
  }

  async function rest(req: Request, url: URL, sub: string): Promise<Response> {
    // The anon key as Bearer may call only the RPCs registered with { anon: true } (GRANT ... TO anon); nothing else.
    const anonCall = req.headers.get("authorization") === `Bearer ${anonKey}` && sub.startsWith("rpc/") && anonRpcs.has(sub.slice(4));
    const a = anonCall ? ({ user: null, role: "anon", sessionId: "" } satisfies Auth) : authenticate(req);
    if (a instanceof Response) return a;
    if (sub.startsWith("rpc/")) {
      const name = sub.slice(4);
      const fn = rpcs.get(name);
      if (!fn) return json(404, { code: "PGRST202", message: `Could not find the function public.${name}` });
      const args = req.method === "GET" ? Object.fromEntries(url.searchParams) : await bodyJson(req);
      try {
        const result = await fn(args, { user: a.user, role: a.role });
        return json(200, result === undefined ? null : result);
      } catch (e) {
        return json(400, { code: "P0001", message: e instanceof Error ? e.message : String(e) });
      }
    }
    const table = sub;
    const stored = (state.tables[table] ??= []);
    // employee_today_v lists every officer profile; ones without a seeded row read as "not checked in" (as the real view does).
    const all =
      table === "employee_today_v" && req.method === "GET"
        ? [
            ...stored,
            ...(state.tables.profiles ?? [])
              .filter((p) => p.role === "officer" && !stored.some((v) => v.id === p.id))
              .map((p) => ({
                id: p.id, username: p.username, full_name: p.full_name, hq: p.hq, active: p.active, attendance_id: null, beat: null,
                distributor_name: null, joint_working: null, joint_role: null, joint_name: null, checked_in_at: null, work_started_at: null,
                work_ended_at: null, selfie_path: null, visits_today: 0, orders_today: 0, last_lat: null, last_lng: null, last_seen: null,
                status: "not_checked_in", location_off_since: null, location_mismatch: false,
              })),
          ]
        : stored;
    const policy = policies[table];
    const guarded = policy && a.user && a.role !== "service_role" ? policy : null;
    const user = a.user as FakeUser;
    const rows = guarded ? all.filter((r) => guarded(r, { user, role: a.role })) : all;
    const wantsRep = (req.headers.get("prefer") ?? "").includes("return=representation");
    const single = (req.headers.get("accept") ?? "").includes("application/vnd.pgrst.object+json");
    const select = url.searchParams.get("select");
    const reply = (status: number, list: Row[]) => {
      const out = project(list, select);
      if (single) {
        if (out.length !== 1) {
          return json(406, {
            code: "PGRST116",
            details: `The result contains ${out.length} rows`,
            hint: null,
            message: "JSON object requested, multiple (or no) rows returned",
          });
        }
        return json(status, out[0]);
      }
      return json(status, out);
    };
    if (req.method === "GET") {
      let out = filterRows(rows, url);
      const order = url.searchParams.get("order");
      if (order) {
        const keys = order.split(",").map((o) => {
          const [col = "", ...mods] = o.split(".");
          return { col, desc: mods.includes("desc"), nullsFirst: mods.includes("nullsfirst") ? true : mods.includes("nullslast") ? false : mods.includes("desc") };
        });
        out = [...out].sort((x, y) => {
          for (const k of keys) {
            const xv = x[k.col];
            const yv = y[k.col];
            if (xv == null || yv == null) {
              if (xv == null && yv == null) continue;
              return (xv == null ? -1 : 1) * (k.nullsFirst ? 1 : -1);
            }
            const c = typeof xv === "number" && typeof yv === "number" ? xv - yv : String(xv) < String(yv) ? -1 : String(xv) > String(yv) ? 1 : 0;
            if (c) return k.desc ? -c : c;
          }
          return 0;
        });
      }
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = url.searchParams.get("limit");
      out = out.slice(offset, limit === null ? undefined : offset + Number(limit));
      return reply(200, out);
    }
    if (req.method === "POST") {
      const raw = await req.clone().json().catch(() => ({}));
      const list = (Array.isArray(raw) ? raw : [raw]) as Row[];
      if (guarded && list.some((r) => !guarded(r, { user, role: a.role }))) {
        return json(403, { code: "42501", message: `new row violates row-level security policy for table "${table}"` });
      }
      for (const r of list) all.push({ ...r });
      return wantsRep ? reply(201, list) : empty(201);
    }
    if (req.method === "PATCH") {
      const patch = await bodyJson(req);
      const hit = filterRows(rows, url);
      // USING doubles as WITH CHECK: every patched row must still pass the policy, else nothing is written.
      if (guarded && hit.some((r) => !guarded({ ...r, ...patch }, { user, role: a.role }))) {
        return json(403, { code: "42501", message: `new row violates row-level security policy for table "${table}"` });
      }
      for (const r of hit) Object.assign(r, patch);
      return wantsRep ? reply(200, hit) : empty(204);
    }
    if (req.method === "DELETE") {
      const hit = new Set(filterRows(rows, url));
      state.tables[table] = all.filter((r) => !hit.has(r));
      return wantsRep ? reply(200, [...hit]) : empty(204);
    }
    return json(405, { message: "method not allowed" });
  }

  // ---- Storage ------------------------------------------------------------------------------
  async function storage(req: Request, sub: string): Promise<Response> {
    const a = authenticate(req);
    if (a instanceof Response) return a;
    const err = (status: number, error: string, message: string) => json(status, { statusCode: String(status), error, message });
    if (sub.startsWith("object/sign/") && req.method === "POST") {
      const b = await bodyJson(req);
      const expiresIn = b.expiresIn;
      if (typeof expiresIn !== "number" || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_SIGN_EXPIRES_S) {
        return err(400, "InvalidRequest", `expiresIn must be an integer between 1 and ${MAX_SIGN_EXPIRES_S} seconds`);
      }
      const target = safeDecode(sub.slice("object/sign/".length));
      if (target === null) return err(400, "InvalidRequest", "malformed path encoding");
      const dotted = (path: string) => path.split("/").some((seg) => seg === ".." || seg === ".");
      const signed = (key: string) => `/object/sign/${key}?token=fake-${randomUUID()}`;
      if (!target.includes("/")) {
        // batch (createSignedUrls): POST object/sign/<bucket> { paths, expiresIn }
        const paths = Array.isArray(b.paths) ? (b.paths as unknown[]).filter((x): x is string => typeof x === "string") : [];
        return json(
          200,
          paths.map((path) => {
            const key = `${target}/${path}`;
            return !dotted(path) && state.storage[key]
              ? { error: null, path, signedURL: signed(key) }
              : { error: "Object not found", path, signedURL: null };
          }),
        );
      }
      if (dotted(target) || !state.storage[target]) return err(404, "not_found", "Object not found");
      return json(200, { signedURL: signed(target) });
    }
    if (sub.startsWith("object/") && (req.method === "POST" || req.method === "PUT")) {
      const key = safeDecode(sub.slice("object/".length));
      if (key === null) return err(400, "InvalidRequest", "malformed path encoding");
      const folder = key.split("/")[1];
      if (a.role !== "service_role" && (!a.user || folder !== a.user.id)) {
        return err(403, "Unauthorized", "new row violates row-level security policy");
      }
      if (state.storage[key] && req.headers.get("x-upsert") !== "true") {
        return err(409, "Duplicate", "The resource already exists");
      }
      const type = req.headers.get("content-type") ?? "";
      let bytes: Buffer;
      let contentType = type;
      if (type.startsWith("multipart/form-data")) {
        const form = await req.formData();
        const blob = [...form.values()].find((v): v is File => typeof v !== "string");
        bytes = blob ? Buffer.from(await blob.arrayBuffer()) : Buffer.alloc(0);
        contentType = blob?.type ?? "";
      } else {
        bytes = Buffer.from(await req.arrayBuffer());
      }
      state.storage[key] = { contentType, size: bytes.length, data: bytes.toString("base64") };
      return json(200, { Id: randomUUID(), Key: key });
    }
    return err(404, "not_found", "not found");
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const body = await req.clone().text().then((t) => { try { return t ? JSON.parse(t) : null; } catch { return t; } }).catch(() => null);
    calls.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      apikey: req.headers.get("apikey"),
      authorization: req.headers.get("authorization"),
      body,
    });
    const idx = failures.findIndex((f) => url.pathname.startsWith(f.prefix));
    if (idx >= 0) {
      const [f] = failures.splice(idx, 1);
      if (f && "timeout" in f.failure) throw new DOMException("The operation timed out.", "TimeoutError");
      if (f && "status" in f.failure) return json(f.failure.status, { message: "injected failure" });
    }
    const m = /^\/(auth|rest|storage)\/v1\/(.*)$/.exec(url.pathname);
    if (!m) return json(404, { message: "not found" });
    const [, svc, sub = ""] = m;
    const apikey = req.headers.get("apikey");
    if (!apikey) return json(401, { message: "No API key found in request" });
    if (apikey !== anonKey && apikey !== FAKE_SERVICE_KEY) return json(401, { message: "Invalid API key" });
    if (svc === "auth") return auth(req, url, sub);
    if (svc === "rest") return rest(req, url, sub);
    return storage(req, sub);
  }

  const fetch = (input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init));

  return {
    fetch,
    handle,
    state,
    calls,
    addUser,
    tokenFor,
    serviceKey: FAKE_SERVICE_KEY,
    rpc(name: string, fn: RpcHandler, opts: { anon?: boolean } = {}) {
      rpcs.set(name, fn);
      if (opts.anon) anonRpcs.add(name);
    },
    failNext(pathPrefix: string, failure: Failure) {
      failures.push({ prefix: pathPrefix, failure });
    },
    /** Replace the state (control route /__fake/seed). Sessions are cleared. */
    seed(next: Partial<FakeState>) {
      Object.assign(state, emptyState(), next);
    },
    reset() {
      Object.assign(state, emptyState());
      calls.length = 0;
      failures.length = 0;
      rpcs.clear();
      anonRpcs.clear();
    },
    setClock(fn: () => number) {
      now = fn;
    },
  };
}

export type Fake = ReturnType<typeof createFake>;
