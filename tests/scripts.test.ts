import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Dynamic path import: the scripts are plain .mjs (allowJs is off).
const apply: any = await import(["..", "scripts", "apply-migrations.mjs"].join("/"));
const admin: any = await import(["..", "scripts", "create-admin.mjs"].join("/"));

const TOKEN = "sbp_TOPSECRET_token_value";
const KEY = "service-SECRET-key-xyz";
const PASS = "correct horse battery";

type Call = { url: string; init: { method: string; headers: Record<string, string>; body: string } };

function fakeFetch(handler: (call: Call, n: number) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  const f = async (url: string, init: Call["init"]) => {
    calls.push({ url, init });
    const r = handler({ url, init }, calls.length);
    const status = r.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => (r.body === undefined ? "" : JSON.stringify(r.body)) };
  };
  return { f, calls };
}

function sink() {
  const lines: string[] = [];
  return { fn: (s: string) => lines.push(s), lines, text: () => lines.join("\n") };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fa-mig-"));
  const files: Record<string, string> = {
    "010_analytics.sql": "select 10;",
    "002_rls.sql": "select 2;",
    "001_schema.sql": "select 1;",
    "notes.txt": "ignored",
  };
  for (const [n, sql] of Object.entries(files)) writeFileSync(join(dir, n), sql);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const body = (c: Call | undefined) => JSON.parse(c!.init.body).query as string;
const at = (calls: Call[], i: number) => calls[i]!;

describe("apply-migrations", () => {
  const run = (over: Record<string, unknown>) => {
    const o = sink();
    const e = sink();
    return apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: o.fn, err: e.fn, argv: ["--project-ref", "abc123"], ...over }).then((code: number) => ({ code, o, e }));
  };

  it("lists files in numeric order, ignoring non-migrations", () => {
    expect(apply.listMigrations(dir)).toEqual(["001_schema.sql", "002_rls.sql", "010_analytics.sql"]);
  });

  it("creates the locked-down ledger, applies each file in its own request, ledger after success", async () => {
    const { f, calls } = fakeFetch((c, n) => ({ body: n === 2 ? [] : [] }));
    const { code } = await run({ fetch: f });
    expect(code).toBe(0);
    expect(calls).toHaveLength(2 + 3);
    expect(at(calls, 0).url).toBe("https://api.supabase.com/v1/projects/abc123/database/query");
    expect(at(calls, 0).init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const ledger = body(calls[0]);
    expect(ledger).toContain("create table if not exists public._fa_migrations");
    expect(ledger).toContain("enable row level security");
    expect(ledger).toContain("revoke all on table public._fa_migrations from public, anon, authenticated, service_role");
    expect(ledger).not.toMatch(/\bgrant\b/i);
    const applied = calls.slice(2).map(body);
    expect(applied[0]).toMatch(/^select 1;\ninsert into public\._fa_migrations \(name\) values \('001_schema\.sql'\)/);
    expect(applied[1]).toContain("select 2;");
    expect(applied[2]).toContain("select 10;");
    expect(applied.every((q: string) => q.split("select").length === 3 || q.includes("insert into"))).toBe(true);
  });

  it("skips files already in the ledger (001/002 are never re-sent)", async () => {
    const { f, calls } = fakeFetch((_c, n) => ({ body: n === 2 ? [{ name: "001_schema.sql" }, { name: "002_rls.sql" }] : [] }));
    const { code, o } = await run({ fetch: f });
    expect(code).toBe(0);
    expect(calls).toHaveLength(3);
    expect(body(calls[2])).toContain("select 10;");
    expect(o.text()).toContain("skip 001_schema.sql");
    expect(o.text()).toContain("skip 002_rls.sql");
  });

  it("stops on the first error with exit 1 and does not run later files", async () => {
    const { f, calls } = fakeFetch((_c, n) => (n === 3 ? { status: 400, body: { message: `syntax error near ${TOKEN}` } } : { body: [] }));
    const { code, e } = await run({ fetch: f });
    expect(code).toBe(1);
    expect(calls).toHaveLength(3); // ledger, select, 001 (failed); 002 never sent
    expect(e.text()).toContain("001_schema.sql failed");
    expect(e.text()).toContain("HTTP 400");
    expect(e.text()).not.toContain(TOKEN);
  });

  it("dry run makes no request", async () => {
    const { f, calls } = fakeFetch(() => ({ body: [] }));
    const { code, o } = await run({ fetch: f, argv: ["--project-ref", "abc123", "--dry-run"] });
    expect(code).toBe(0);
    expect(calls).toHaveLength(0);
    expect(o.text()).toContain("would consider 001_schema.sql");
  });

  it("rejects secrets in argv and never prints them", async () => {
    const { f, calls } = fakeFetch(() => ({ body: [] }));
    for (const argv of [["--project-ref", "abc123", "--token", TOKEN], ["--project-ref", "abc123", TOKEN], [`--access-token=${TOKEN}`]]) {
      const { code, o, e } = await run({ fetch: f, argv, env: {} });
      expect(code).toBe(1);
      expect(o.text() + e.text()).not.toContain(TOKEN);
    }
    expect(calls).toHaveLength(0);
  });

  it("needs the token from env, and a network error never leaks it", async () => {
    expect((await run({ env: {}, fetch: fakeFetch(() => ({})).f })).code).toBe(1);
    const boom = async () => {
      throw new Error(`connect failed with ${TOKEN}`);
    };
    const { code, e } = await run({ fetch: boom });
    expect(code).toBe(1);
    expect(e.text()).not.toContain(TOKEN);
  });
});

describe("create-admin", () => {
  const env = { SUPABASE_URL: "https://proj.supabase.co/", SUPABASE_SERVICE_ROLE_KEY: KEY };
  const prompts = (...answers: string[]) => {
    let i = 0;
    return async () => answers[i++];
  };
  const run = (over: Record<string, unknown>) => {
    const o = sink();
    const e = sink();
    return admin.main({ env, out: o.fn, err: e.fn, argv: ["--username", "boss", "--full-name", "The Boss"], ...over }).then((code: number) => ({ code, o, e }));
  };

  it("creates the user with role in app_metadata only", async () => {
    const { f, calls } = fakeFetch(() => ({ body: { id: "u1" } }));
    const { code, o, e } = await run({ fetch: f, prompt: prompts(PASS, PASS) });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(at(calls, 0).url).toBe("https://proj.supabase.co/auth/v1/admin/users");
    expect(at(calls, 0).init.headers.authorization).toBe(`Bearer ${KEY}`);
    const b = JSON.parse(at(calls, 0).init.body);
    expect(b.app_metadata).toEqual({ role: "admin" });
    expect(b.user_metadata).toEqual({ username: "boss", full_name: "The Boss" });
    expect(JSON.stringify(b.user_metadata)).not.toContain("role");
    expect(b.email).toBe("boss@users.field-assist.internal");
    expect(b.email_confirm).toBe(true);
    expect(b.password).toBe(PASS);
    expect(o.text() + e.text()).not.toContain(PASS);
    expect(o.text() + e.text()).not.toContain(KEY);
  });

  it("rejects mismatched passwords without a request", async () => {
    const { f, calls } = fakeFetch(() => ({ body: {} }));
    const { code, e } = await run({ fetch: f, prompt: prompts(PASS, PASS + "x") });
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(e.text()).toContain("do not match");
    expect(e.text()).not.toContain(PASS);
  });

  it("rejects a password under 12 characters", async () => {
    const { f, calls } = fakeFetch(() => ({ body: {} }));
    const short = "elevenchars";
    expect(short).toHaveLength(11);
    const { code, e } = await run({ fetch: f, prompt: prompts(short, short) });
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(e.text()).toContain("at least 12");
    expect(e.text()).not.toContain(short);
    expect((await run({ fetch: fakeFetch(() => ({ body: {} })).f, prompt: prompts("twelve chars", "twelve chars") })).code).toBe(0);
  });

  it("rejects secrets in argv", async () => {
    const { f, calls } = fakeFetch(() => ({ body: {} }));
    for (const argv of [["--username", "boss", "--password", PASS], ["--username", "boss", "--service-key", KEY], ["--username", "boss", PASS]]) {
      const { code, o, e } = await run({ fetch: f, argv, prompt: prompts(PASS, PASS) });
      expect(code).toBe(1);
      expect(o.text() + e.text()).not.toContain(PASS);
      expect(o.text() + e.text()).not.toContain(KEY);
    }
    expect(calls).toHaveLength(0);
  });

  it("never prints the key or password on an API error", async () => {
    const { f } = fakeFetch(() => ({ status: 422, body: { msg: `bad ${KEY} ${PASS}` } }));
    const { code, o, e } = await run({ fetch: f, prompt: prompts(PASS, PASS) });
    expect(code).toBe(1);
    expect(e.text()).toContain("HTTP 422");
    for (const s of [KEY, PASS]) expect(o.text() + e.text()).not.toContain(s);
  });

  it("needs SUPABASE_URL, the service key and a valid username", async () => {
    const f = fakeFetch(() => ({ body: {} })).f;
    expect((await run({ fetch: f, env: { SUPABASE_URL: env.SUPABASE_URL }, prompt: prompts(PASS, PASS) })).code).toBe(1);
    expect((await run({ fetch: f, env: { SUPABASE_SERVICE_ROLE_KEY: KEY }, prompt: prompts(PASS, PASS) })).code).toBe(1);
    expect((await run({ fetch: f, argv: ["--username", "Bad Name"], prompt: prompts(PASS, PASS) })).code).toBe(1);
  });
});
