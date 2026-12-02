import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Edge cases for T4.2a ops scripts. Dynamic path import: the scripts are plain .mjs (allowJs is off).
const apply: any = await import(["..", "scripts", "apply-migrations.mjs"].join("/"));
const admin: any = await import(["..", "scripts", "create-admin.mjs"].join("/"));

const TOKEN = "sbp_TOPSECRET_token_value_0123456789";
const KEY = "service-SECRET-key-xyz-0123456789";
const PASS = "correct horse battery";

type Init = { method: string; headers: Record<string, string>; body: string; signal?: unknown };
type Call = { url: string; init: Init };
type Reply = { status?: number; text?: string; body?: unknown };

/** Fake fetch; `text` is sent raw (HTML etc.), `body` is JSON-encoded. */
function fakeFetch(handler: (call: Call, n: number) => Reply) {
  const calls: Call[] = [];
  const f = async (url: string, init: Init) => {
    calls.push({ url, init });
    const r = handler({ url, init }, calls.length);
    const status = r.status ?? 200;
    const raw = r.text ?? (r.body === undefined ? "" : JSON.stringify(r.body));
    return { ok: status >= 200 && status < 300, status, text: async () => raw };
  };
  return { f, calls };
}

function sink() {
  const lines: string[] = [];
  return { fn: (s: string) => lines.push(s), lines, text: () => lines.join("\n") };
}

const q = (c: Call | undefined) => JSON.parse(c!.init.body).query as string;

let dir: string;
const write = (files: Record<string, string>) => {
  for (const [n, sql] of Object.entries(files)) writeFileSync(join(dir, n), sql);
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fa-mig-edge-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("apply-migrations edge: argv and ref", () => {
  const run = (argv: string[], over: Record<string, unknown> = {}) => {
    const o = sink();
    const e = sink();
    const ff = fakeFetch(() => ({ body: [] }));
    return apply
      .main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: o.fn, err: e.fn, fetch: ff.f, argv, ...over })
      .then((code: number) => ({ code, o, e, calls: ff.calls }));
  };

  it.each([
    ["../other"],
    ["abc/../xyz"],
    ["abc?x=1"],
    ["abc#frag"],
    ["abc%2Fdef"],
    ["ABC123"],
    ["abc 123"],
    [""],
    ["a".repeat(65)],
  ])("rejects ref %j before any request is built", async (ref) => {
    write({ "001_a.sql": "select 1;" });
    const { code, calls, e } = await run(["--project-ref", ref]);
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(e.text()).toContain("--project-ref");
  });

  it("accepts a 64-char ref (upper boundary) and puts it verbatim in the URL", async () => {
    write({ "001_a.sql": "select 1;" });
    const ref = "a".repeat(64);
    const { code, calls } = await run(["--project-ref", ref]);
    expect(code).toBe(0);
    expect(calls[0]!.url).toBe(`https://api.supabase.com/v1/projects/${ref}/database/query`);
  });

  it("rejects --project-ref=<value> form and never echoes the value (even when it is the token)", async () => {
    const { code, o, e, calls } = await run([`--project-ref=${TOKEN}`]);
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(o.text() + e.text()).not.toContain(TOKEN);
  });

  it("does not echo a token passed as the ref value (fails REF_RE)", async () => {
    const { code, o, e } = await run(["--project-ref", TOKEN], { env: {} });
    expect(code).toBe(1);
    expect(o.text() + e.text()).not.toContain(TOKEN);
  });

  it("rejects --project-ref with no value, and an empty argv", async () => {
    expect((await run(["--project-ref"])).code).toBe(1);
    expect((await run([])).code).toBe(1);
    expect((await run(["--dry-run"])).code).toBe(1);
  });

  it("last --project-ref wins when repeated (both validated)", async () => {
    expect(apply.parseArgs(["--project-ref", "aaa", "--project-ref", "bbb"])).toEqual({ ref: "bbb", dryRun: false });
    expect(() => apply.parseArgs(["--project-ref", "aaa", "--project-ref", "../x"])).toThrow();
  });
});

describe("apply-migrations edge: env", () => {
  const run = (env: Record<string, string | undefined>) => {
    const o = sink();
    const e = sink();
    const ff = fakeFetch(() => ({ body: [] }));
    write({ "001_a.sql": "select 1;" });
    return apply
      .main({ dir, env, out: o.fn, err: e.fn, fetch: ff.f, argv: ["--project-ref", "abc123"] })
      .then((code: number) => ({ code, o, e, calls: ff.calls }));
  };

  it("missing or empty SUPABASE_ACCESS_TOKEN fails before any request", async () => {
    for (const env of [{}, { SUPABASE_ACCESS_TOKEN: "" }, { SUPABASE_ACCESS_TOKEN: undefined }]) {
      const { code, calls, e } = await run(env);
      expect(code).toBe(1);
      expect(calls).toHaveLength(0);
      expect(e.text()).toContain("SUPABASE_ACCESS_TOKEN is not set");
    }
  });

  it("whitespace-only SUPABASE_ACCESS_TOKEN is treated as not set", async () => {
    const { code, calls } = await run({ SUPABASE_ACCESS_TOKEN: "   " });
    expect(calls).toHaveLength(0);
    expect(code).toBe(1);
  });

  it("dry run does not read the ledger (no fetch at all)", async () => {
    const o = sink();
    const ff = fakeFetch(() => ({ body: [] }));
    write({ "001_a.sql": "select 1;" });
    const code = await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: o.fn, err: sink().fn, fetch: ff.f, argv: ["--dry-run", "--project-ref", "abc123"] });
    expect(code).toBe(0);
    expect(ff.calls).toHaveLength(0);
    expect(o.text()).toContain("1 migration file(s)");
  });
});

describe("apply-migrations edge: migration files", () => {
  it("ignores non-.sql files, README, uppercase, missing-underscore and quoted names", () => {
    write({
      "001_a.sql": "",
      "README.md": "",
      "README": "",
      "002_b.SQL": "",
      "003_C.sql": "",
      "004.sql": "",
      "005_x.sql.bak": "",
      "006_it's.sql": "",
      "007_a';drop table x;--.sql": "",
      "abc_d.sql": "",
    });
    expect(apply.listMigrations(dir)).toEqual(["001_a.sql"]);
  });

  it("sorts numerically: 9 < 010 < 10 < 11 (ties by name)", () => {
    write({ "10_ten.sql": "", "9_nine.sql": "", "010_ten.sql": "", "11_eleven.sql": "", "2_two.sql": "" });
    expect(apply.listMigrations(dir)).toEqual(["2_two.sql", "9_nine.sql", "010_ten.sql", "10_ten.sql", "11_eleven.sql"]);
  });

  it("duplicate numeric prefixes are both kept, ordered by name", () => {
    write({ "003_b.sql": "", "003_a.sql": "" });
    expect(apply.listMigrations(dir)).toEqual(["003_a.sql", "003_b.sql"]);
  });

  it("an empty directory applies nothing and still succeeds", async () => {
    const ff = fakeFetch(() => ({ body: [] }));
    const o = sink();
    const code = await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: o.fn, err: sink().fn, fetch: ff.f, argv: ["--project-ref", "abc123"] });
    expect(code).toBe(0);
    expect(ff.calls).toHaveLength(2); // ledger create + select only
    expect(o.text()).toContain("done: 0 applied, 0 skipped");
  });

  it("an empty file is sent with its ledger insert in the same request", async () => {
    write({ "001_empty.sql": "" });
    const ff = fakeFetch(() => ({ body: [] }));
    const code = await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: sink().fn, err: sink().fn, fetch: ff.f, argv: ["--project-ref", "abc123"] });
    expect(code).toBe(0);
    expect(ff.calls).toHaveLength(3);
    expect(q(ff.calls[2])).toBe("\ninsert into public._fa_migrations (name) values ('001_empty.sql') on conflict do nothing;");
  });

  it("CRLF SQL is sent intact with the ledger insert appended", async () => {
    write({ "001_a.sql": "select 1;\r\nselect 2;\r\n" });
    const ff = fakeFetch(() => ({ body: [] }));
    await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: sink().fn, err: sink().fn, fetch: ff.f, argv: ["--project-ref", "abc123"] });
    const sql = q(ff.calls[2]);
    expect(sql.startsWith("select 1;\r\nselect 2;\r\n\ninsert into public._fa_migrations")).toBe(true);
  });

  it("a UTF-8 BOM is stripped before the SQL is sent", async () => {
    write({ "001_a.sql": "﻿select 1;" });
    const ff = fakeFetch(() => ({ body: [] }));
    await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: sink().fn, err: sink().fn, fetch: ff.f, argv: ["--project-ref", "abc123"] });
    expect(q(ff.calls[2]).charCodeAt(0)).not.toBe(0xfeff);
  });

  it("a quoted filename can never reach the ledger insert (FILE_RE filters it)", async () => {
    write({ "001_a.sql": "select 1;", "002_x');drop table t;--.sql": "select 2;" });
    const ff = fakeFetch(() => ({ body: [] }));
    const code = await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: sink().fn, err: sink().fn, fetch: ff.f, argv: ["--project-ref", "abc123"] });
    expect(code).toBe(0);
    expect(ff.calls).toHaveLength(3);
    for (const c of ff.calls) expect(q(c)).not.toContain("drop table t");
  });

  it("ledger rows not in the directory are ignored; unknown fields in rows are tolerated", async () => {
    write({ "001_a.sql": "select 1;" });
    const ff = fakeFetch((_c, n) => ({ body: n === 2 ? [{ name: "999_gone.sql", applied_at: "x" }] : [] }));
    const o = sink();
    const code = await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: o.fn, err: sink().fn, fetch: ff.f, argv: ["--project-ref", "abc123"] });
    expect(code).toBe(0);
    expect(o.text()).toContain("done: 1 applied, 0 skipped");
  });
});

describe("apply-migrations edge: HTTP failures", () => {
  const run = (handler: (c: Call, n: number) => Reply) => {
    write({ "001_a.sql": "select 1;", "002_b.sql": "select 2;" });
    const ff = fakeFetch(handler);
    const o = sink();
    const e = sink();
    return apply
      .main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: o.fn, err: e.fn, fetch: ff.f, argv: ["--project-ref", "abc123"] })
      .then((code: number) => ({ code, o, e, calls: ff.calls }));
  };

  it("non-2xx with an HTML body: exit 1, status only, no HTML dumped", async () => {
    const { code, e, calls } = await run((_c, n) => (n === 1 ? { status: 502, text: `<html><body>Bad Gateway ${TOKEN}</body></html>` } : { body: [] }));
    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
    expect(e.text()).toBe("error: HTTP 502");
  });

  it("429 on a file: exit 1, later files not sent, status reported", async () => {
    const { code, e, calls } = await run((_c, n) => (n === 3 ? { status: 429, body: { message: "rate limited" } } : { body: [] }));
    expect(code).toBe(1);
    expect(calls).toHaveLength(3);
    expect(e.text()).toContain("001_a.sql failed: HTTP 429: rate limited");
  });

  it("2xx with an HTML (non-JSON) body on the ledger select: exit 1, token not leaked", async () => {
    const { code, e, calls } = await run((_c, n) => (n === 2 ? { status: 200, text: `<html>${TOKEN}</html>` } : { body: [] }));
    expect(code).toBe(1);
    expect(calls).toHaveLength(2);
    expect(e.text()).not.toContain(TOKEN);
  });

  it("2xx with a non-array error payload on the ledger select: exit 1, no file sent", async () => {
    const { code, calls } = await run((_c, n) => (n === 2 ? { status: 200, body: { message: "permission denied" } } : { body: [] }));
    expect(code).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it("2xx with an empty body on the ledger select is treated as no rows", async () => {
    const { code, calls } = await run(() => ({ status: 201, text: "" }));
    expect(code).toBe(0);
    expect(calls).toHaveLength(4);
  });

  it("each request carries an abort signal (a hung API must not hang the script)", async () => {
    const { calls } = await run(() => ({ body: [] }));
    expect(calls[0]!.init.signal).toBeDefined();
  });

  it("a rejected fetch (timeout/abort) on a file stops the run with exit 1", async () => {
    write({ "001_a.sql": "select 1;", "002_b.sql": "select 2;" });
    let n = 0;
    const f = async () => {
      n++;
      if (n === 3) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      return { ok: true, status: 200, text: async () => "[]" };
    };
    const e = sink();
    const code = await apply.main({ dir, env: { SUPABASE_ACCESS_TOKEN: TOKEN }, out: sink().fn, err: e.fn, fetch: f, argv: ["--project-ref", "abc123"] });
    expect(code).toBe(1);
    expect(n).toBe(3);
    expect(e.text()).toContain("001_a.sql failed");
  });
});

describe("apply-migrations edge: secret leakage", () => {
  const run = (f: unknown, token = TOKEN) => {
    write({ "001_a.sql": "select 1;" });
    const o = sink();
    const e = sink();
    return apply
      .main({ dir, env: { SUPABASE_ACCESS_TOKEN: token }, out: o.fn, err: e.fn, fetch: f, argv: ["--project-ref", "abc123"] })
      .then((code: number) => ({ code, all: o.text() + "\n" + e.text() }));
  };

  it("token in a thrown Error message and stack is not printed", async () => {
    const f = async () => {
      const err = new Error(`fetch failed for Bearer ${TOKEN}`);
      err.stack = `Error: ${TOKEN}\n    at x (${TOKEN}:1:1)`;
      throw err;
    };
    const { code, all } = await run(f);
    expect(code).toBe(1);
    expect(all).not.toContain(TOKEN);
  });

  it("a non-Error thrown value containing the token is redacted", async () => {
    const f = async () => {
      throw `raw ${TOKEN}`;
    };
    const { all } = await run(f);
    expect(all).not.toContain(TOKEN);
  });

  it("token in a JSON error body message is redacted", async () => {
    const { all } = await run(fakeFetch(() => ({ status: 401, body: { message: `invalid token ${TOKEN}` } })).f);
    expect(all).toContain("HTTP 401");
    expect(all).not.toContain(TOKEN);
  });

  it("token split across lines in the error body is not reassembled in output", async () => {
    const half = TOKEN.length >> 1;
    const { all } = await run(fakeFetch(() => ({ status: 400, body: { message: `${TOKEN.slice(0, half)}\n${TOKEN.slice(half)}` } })).f);
    expect(all.replace(/\s/g, "")).not.toContain(TOKEN);
  });

  it("URL-encoded token (with reserved chars) in the error body is redacted", async () => {
    const odd = "sbp_a/b+c=d&e";
    const { all } = await run(fakeFetch(() => ({ status: 400, body: { message: `bad ${encodeURIComponent(odd)}` } })).f, odd);
    expect(all).not.toContain(encodeURIComponent(odd));
  });

  it("truncation at 300 chars never leaves a partial token prefix in the output", async () => {
    const pad = "x".repeat(300 - 10);
    const { all } = await run(fakeFetch(() => ({ status: 400, body: { message: `${pad}${TOKEN}` } })).f);
    expect(all).not.toContain(TOKEN.slice(0, 10));
  });
});

describe("create-admin edge", () => {
  const env = { SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: KEY };
  const prompts = (...answers: string[]) => {
    let i = 0;
    return async () => answers[i++];
  };
  const run = (over: Record<string, unknown> = {}) => {
    const o = sink();
    const e = sink();
    const ff = fakeFetch(() => ({ body: { id: "u1" } }));
    return admin
      .main({ env, out: o.fn, err: e.fn, fetch: ff.f, prompt: prompts(PASS, PASS), argv: ["--username", "boss"], ...over })
      .then((code: number) => ({ code, o, e, calls: ff.calls, all: o.text() + "\n" + e.text() }));
  };

  it("password of exactly 12 accepted, 11 rejected", async () => {
    const p12 = "abcdefghijkl";
    const p11 = "abcdefghijk";
    expect((await run({ prompt: prompts(p12, p12) })).code).toBe(0);
    const r = await run({ prompt: prompts(p11, p11) });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it("12 unicode letters (BMP) accepted and sent unchanged", async () => {
    const p = "パスワードパスワードパス";
    expect([...p]).toHaveLength(12);
    const r = await run({ prompt: prompts(p, p) });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.calls[0]!.init.body).password).toBe(p);
  });

  it("6 astral emoji (12 UTF-16 units, 6 characters) is rejected as under 12 characters", async () => {
    const p = "🔒🔒🔒🔒🔒🔒";
    expect(p.length).toBe(12);
    const r = await run({ prompt: prompts(p, p) });
    expect(r.code).toBe(1);
  });

  it("whitespace-only 12-char password is rejected", async () => {
    const p = " ".repeat(12);
    const r = await run({ prompt: prompts(p, p) });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it("empty password is rejected without a request", async () => {
    const r = await run({ prompt: prompts("", "") });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it.each([[""], ["ab"], ["a".repeat(31)], ["Boss"], ["bo ss"], ["bo@ss"]])("rejects username %j before prompting", async (u) => {
    let prompted = 0;
    const r = await run({ argv: ["--username", u], prompt: async () => (prompted++, PASS) });
    expect(r.code).toBe(1);
    expect(prompted).toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  it("username boundaries 3 and 30 are accepted", async () => {
    expect((await run({ argv: ["--username", "abc"] })).code).toBe(0);
    expect((await run({ argv: ["--username", "a".repeat(30)] })).code).toBe(0);
  });

  it("--username with no value and --username=<x> form are rejected", async () => {
    expect((await run({ argv: ["--username"] })).code).toBe(1);
    expect((await run({ argv: ["--username=boss"] })).code).toBe(1);
  });

  it("blank --full-name falls back to the username", async () => {
    const r = await run({ argv: ["--username", "boss", "--full-name", "   "] });
    expect(JSON.parse(r.calls[0]!.init.body).user_metadata.full_name).toBe("boss");
  });

  it("duplicate user (422) gives a clean one-line message without secrets", async () => {
    const ff = fakeFetch(() => ({ status: 422, body: { code: 422, error_code: "email_exists", msg: "A user with this email address has already been registered" } }));
    const r = await run({ fetch: ff.f });
    expect(r.code).toBe(1);
    expect(r.e.text()).toBe("error: user creation failed: HTTP 422: A user with this email address has already been registered");
    expect(r.all).not.toContain(PASS);
    expect(r.all).not.toContain(KEY);
  });

  it("non-JSON HTML error body is not dumped", async () => {
    const ff = fakeFetch(() => ({ status: 500, text: `<html>${KEY}</html>` }));
    const r = await run({ fetch: ff.f });
    expect(r.e.text()).toBe("error: user creation failed: HTTP 500");
  });

  it("password echoed in the request body is never written to out/err, even if fetch throws with the body", async () => {
    const f = async (_u: string, init: Init) => {
      throw new Error(`request failed: ${init.body}`);
    };
    const r = await run({ fetch: f });
    expect(r.code).toBe(1);
    expect(r.all).not.toContain(PASS);
    expect(r.all).not.toContain(KEY);
  });

  it("truncation at 200 chars never leaves a partial password prefix", async () => {
    const pad = "x".repeat(200 - 8);
    const ff = fakeFetch(() => ({ status: 400, body: { msg: `${pad}${PASS}` } }));
    const r = await run({ fetch: ff.f });
    expect(r.all).not.toContain(PASS.slice(0, 8));
  });

  it.each([
    [{ SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: KEY }],
    [{ SUPABASE_URL: "   ", SUPABASE_SERVICE_ROLE_KEY: KEY }],
    [{ SUPABASE_URL: "proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: KEY }],
    [{ SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "" }],
    [{ SUPABASE_URL: "https://proj.supabase.co" }],
  ])("missing/blank env %j fails before prompting", async (e) => {
    let prompted = 0;
    const r = await run({ env: e, prompt: async () => (prompted++, PASS) });
    expect(r.code).toBe(1);
    expect(prompted).toBe(0);
  });

  it("whitespace-only service key is treated as not set", async () => {
    let prompted = 0;
    const r = await run({ env: { SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "   " }, prompt: async () => (prompted++, PASS) });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it("SUPABASE_URL with trailing slashes and spaces is normalised", async () => {
    const r = await run({ env: { SUPABASE_URL: "  https://proj.supabase.co///  ", SUPABASE_SERVICE_ROLE_KEY: KEY } });
    expect(r.calls[0]!.url).toBe("https://proj.supabase.co/auth/v1/admin/users");
  });

  it("a prompt rejection (Ctrl-C) exits 1 without a request", async () => {
    const r = await run({ prompt: async () => Promise.reject(new Error("aborted")) });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(r.e.text()).toBe("error: aborted");
  });
});

describe("create-admin readHidden edge", () => {
  class FakeTTY extends EventEmitter {
    isTTY = true;
    raw: boolean[] = [];
    paused = false;
    setRawMode(v: boolean) {
      this.raw.push(v);
      return this;
    }
    resume() {
      this.paused = false;
      return this;
    }
    pause() {
      this.paused = true;
      return this;
    }
  }
  const errOut = () => {
    const chunks: string[] = [];
    return { write: (s: string) => chunks.push(s), chunks };
  };

  it("never echoes typed characters to stderr; handles backspace", async () => {
    const tty = new FakeTTY();
    const se = errOut();
    const p = admin.readHidden("Password: ", tty, se);
    tty.emit("data", Buffer.from("secretX\u007fword\r"));
    await expect(p).resolves.toBe("secretword");
    expect(se.chunks.join("")).toBe("Password: \n");
    expect(tty.raw).toEqual([true, false]);
  });

  it("Ctrl-C at the prompt restores the TTY (raw mode off, stdin paused)", async () => {
    const tty = new FakeTTY();
    const p = admin.readHidden("Password: ", tty, errOut());
    tty.emit("data", Buffer.from("abc\u0003"));
    await expect(p).rejects.toThrow("aborted");
    expect(tty.raw.at(-1)).toBe(false);
    expect(tty.paused).toBe(true);
    expect(tty.listenerCount("data")).toBe(0);
  });

  it("piped stdin delivering both lines in one chunk feeds both prompts", async () => {
    const pipe = new FakeTTY();
    pipe.isTTY = false;
    const p1 = admin.readHidden("Password: ", pipe, errOut());
    pipe.emit("data", Buffer.from(`${PASS}\n${PASS}\n`));
    await expect(p1).resolves.toBe(PASS);
    const p2 = admin.readHidden("Repeat password: ", pipe, errOut());
    const timeout = new Promise((r) => setTimeout(() => r("__hang__"), 50));
    expect(await Promise.race([p2, timeout])).toBe(PASS);
  });

  it("piped CRLF input yields the password without a trailing CR", async () => {
    const pipe = new FakeTTY();
    pipe.isTTY = false;
    const p = admin.readHidden("Password: ", pipe, errOut());
    pipe.emit("data", Buffer.from(`${PASS}\r\n`));
    await expect(p).resolves.toBe(PASS);
  });
});
