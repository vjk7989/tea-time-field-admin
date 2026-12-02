// Apply supabase/migrations/*.sql through the Supabase Management API (T4.2a). Node 22 built-ins only.
//   node scripts/apply-migrations.mjs --project-ref <ref> [--dry-run]
// The access token comes only from SUPABASE_ACCESS_TOKEN (never argv) and is never printed.
// Ledger public._fa_migrations records each applied file. It is what makes the apply-once
// migrations 001 and 002 safe (ADR-028): a recorded file is never sent again.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
const FILE_RE = /^(\d+)_[a-z0-9_]+\.sql$/;
const REF_RE = /^[a-z0-9-]{1,64}$/;

const escapeRe = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Redacts each secret, its URL-encoded form, and any copy split by whitespace or line breaks. */
function makeRedactor(secrets) {
  return (text) => {
    let s = String(text);
    for (const secret of secrets()) {
      if (!secret || secret.trim() === "") continue;
      for (const v of new Set([secret, encodeURIComponent(secret)])) {
        s = s.replace(new RegExp([...v].map(escapeRe).join("\\s*"), "g"), "***");
      }
    }
    return s;
  };
}

const TIMEOUT_MS = 60_000;
const MAX_RETRIES = 3;
const MAX_RETRY_AFTER_S = 30;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LEDGER_SQL = `create table if not exists public._fa_migrations (
  name text primary key,
  applied_at timestamptz not null default now()
);
alter table public._fa_migrations enable row level security;
revoke all on table public._fa_migrations from public, anon, authenticated, service_role;`;

/** Returns { ref, dryRun } or throws a message that never contains the offending argument. */
export function parseArgs(argv) {
  let ref;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") dryRun = true;
    else if (argv[i] === "--project-ref" && i + 1 < argv.length) ref = argv[++i];
    else throw new Error("unsupported argument (usage: --project-ref <ref> [--dry-run]; secrets come from env only)");
  }
  if (!ref || !REF_RE.test(ref)) throw new Error("--project-ref <ref> is required (lowercase letters, digits, dashes)");
  return { ref, dryRun };
}

/** Migration files in numeric prefix order. */
export function listMigrations(dir = DEFAULT_DIR) {
  return readdirSync(dir)
    .filter((f) => FILE_RE.test(f))
    .sort((a, b) => Number(a.match(FILE_RE)[1]) - Number(b.match(FILE_RE)[1]) || a.localeCompare(b));
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetch: doFetch = globalThis.fetch,
  dir = DEFAULT_DIR,
  sleep = defaultSleep,
  out = (s) => process.stdout.write(`${s}\n`),
  err = (s) => process.stderr.write(`${s}\n`),
} = {}) {
  const token = env.SUPABASE_ACCESS_TOKEN?.trim() || undefined;
  const redact = makeRedactor(() => [token]);
  try {
    const { ref, dryRun } = parseArgs(argv);
    if (!token) throw new Error("SUPABASE_ACCESS_TOKEN is not set");
    const files = listMigrations(dir);
    if (dryRun) {
      out(`dry run: ${files.length} migration file(s), nothing sent`);
      for (const f of files) out(`  would consider ${f}`);
      return 0;
    }

    const url = `https://api.supabase.com/v1/projects/${ref}/database/query`;
    const post = (query) =>
      doFetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    const run = async (query) => {
      let res = await post(query);
      // 429: retry only when the API says when (Retry-After seconds, capped), at most MAX_RETRIES times
      for (let i = 0; i < MAX_RETRIES && res.status === 429; i++) {
        const secs = Number(res.headers?.get?.("retry-after"));
        if (!Number.isFinite(secs) || secs < 0) break;
        await sleep(Math.min(secs, MAX_RETRY_AFTER_S) * 1000);
        res = await post(query);
      }
      const text = await res.text();
      if (!res.ok) {
        let msg = "";
        try {
          msg = String(JSON.parse(text).message ?? "");
        } catch {
          /* body is not JSON */
        }
        msg = redact(msg).slice(0, 300); // redact first, then truncate
        throw new Error(`HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
      }
      return text ? JSON.parse(text) : [];
    };

    await run(LEDGER_SQL);
    const rows = await run("select name from public._fa_migrations");
    const done = new Set(rows.map((r) => r.name));
    let applied = 0;
    for (const f of files) {
      if (done.has(f)) {
        out(`skip ${f} (already applied)`);
        continue;
      }
      out(`apply ${f}`);
      try {
        // one request per file; the ledger row is inserted by the same request only after the file ran
        await run(`${readFileSync(join(dir, f), "utf-8").replace(/^﻿/, "")}\ninsert into public._fa_migrations (name) values ('${f}') on conflict do nothing;`);
      } catch (e) {
        throw new Error(`${f} failed: ${e.message}`);
      }
      applied++;
    }
    out(`done: ${applied} applied, ${files.length - applied} skipped`);
    return 0;
  } catch (e) {
    err(`error: ${redact(e instanceof Error ? e.message : e)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
