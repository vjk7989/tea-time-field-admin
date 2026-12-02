// T1.8 scaffold checks (admin). No dependencies: node scripts/check-scaffold.mjs
// Covers build-plan T1.8 AC and §2.1, §2.5, §2.12, §2.13.
// Set SKIP_SLOW=1 to skip pnpm typecheck / pnpm lint / pytest.
// Set SQL_PYTHON to override the Python used for the SQL suite.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).split(sep).join("/");
const SKIP_SLOW = process.env.SKIP_SLOW === "1";
const PYTHON = process.env.SQL_PYTHON ?? "G:\\field-assist\\.venv\\Scripts\\python.exe";

// Built by concatenation so this file never matches its own scans.
const PUBLIC_PREFIX = ["NEXT", "PUBLIC", ""].join("_");
const SERVICE_KEY = ["SUPABASE", "SERVICE", "ROLE", "KEY"].join("_");

const out = (s) => process.stdout.write(`${s}\n`);
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([name, true]);
    out(`ok   ${name}`);
  } catch (e) {
    results.push([name, false]);
    out(`FAIL ${name}\n     ${String(e?.message ?? e).split("\n").join("\n     ")}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const exists = (p) => existsSync(join(ROOT, p));
function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32", ...opts });
}

const SKIP_DIRS = new Set([".git", "node_modules", ".next", ".venv", ".pytest_cache", "__pycache__", "test-results", "playwright-report"]);
function walk(dir = ROOT, acc = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, acc);
    else acc.push(relative(ROOT, full).split(sep).join("/"));
  }
  return acc;
}
const FILES = walk();
const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|ya?ml|toml|ini|txt|md|css|html|sql|py|example)$|^\.env|\/\.env|^\.gitignore$|Dockerfile/;

const pkg = JSON.parse(read("package.json"));
const deps = pkg.dependencies ?? {};
const devDeps = pkg.devDependencies ?? {};
const allDeps = { ...deps, ...devDeps };

// ---------- §2.12 dependencies ----------
const COMMON = ["next", "react", "react-dom", "@supabase/ssr", "@supabase/supabase-js", "zod", "server-only", "class-variance-authority", "clsx", "tailwind-merge", "lucide-react", "@radix-ui/react-slot", "@radix-ui/react-dialog", "@radix-ui/react-label", "@radix-ui/react-switch"];
const ADMIN_ONLY = ["leaflet", "@types/leaflet"];
const DEV = ["@eslint/eslintrc", "typescript", "@types/node", "@types/react", "@types/react-dom", "tailwindcss", "@tailwindcss/postcss", "eslint", "eslint-config-next", "eslint-plugin-react", "vitest", "@playwright/test", "@axe-core/playwright"];
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

await check("§2.12 every dependency is an exact semver (no ^ ~ * x latest, ranges, git, URL, file:, workspace:)", () => {
  const bad = Object.entries(allDeps).filter(([, v]) => !EXACT.test(v));
  assert(bad.length === 0, `not exact: ${JSON.stringify(bad)}`);
  for (const k of ["optionalDependencies", "peerDependencies", "bundledDependencies", "overrides"]) {
    assert(!pkg[k] || Object.keys(pkg[k]).length === 0, `unexpected ${k}`);
  }
});

await check("§2.12 dependency set equals common + admin-only + dev exactly", () => {
  const want = new Set([...COMMON, ...ADMIN_ONLY, ...DEV]);
  const have = new Set(Object.keys(allDeps));
  const missing = [...want].filter((d) => !have.has(d));
  const extra = [...have].filter((d) => !want.has(d));
  assert(missing.length === 0 && extra.length === 0, `missing ${missing} / extra ${extra}`);
  const both = Object.keys(deps).filter((d) => d in devDeps);
  assert(both.length === 0, `listed twice: ${both}`);
});

await check("§2.12 runtime packages in dependencies, tooling in devDependencies", () => {
  for (const d of [...COMMON, "leaflet"]) assert(d in deps, `${d} must be in dependencies`);
  for (const d of DEV) assert(d in devDeps, `${d} must be in devDependencies`);
});

await check("§2.12 forbidden packages absent (sharp is field-only, sonner, msw)", () => {
  for (const d of ["sharp", "sonner", "msw"]) assert(!(d in allDeps), `${d} must not be a dependency`);
});

await check("§2.12 next and eslint-config-next share a version; react and react-dom share a version", () => {
  assert(deps.next === devDeps["eslint-config-next"], `${deps.next} vs ${devDeps["eslint-config-next"]}`);
  assert(deps.react === deps["react-dom"], `${deps.react} vs ${deps["react-dom"]}`);
  assert(/^15\./.test(deps.next), `next must be 15.x, got ${deps.next}`);
  assert(/^19\./.test(deps.react), `react must be 19.x, got ${deps.react}`);
});

await check("config files import only declared packages (no phantom deps via pnpm hoisting, e.g. @eslint/eslintrc)", () => {
  for (const f of ["eslint.config.mjs", "next.config.ts"]) {
    const src = read(f);
    for (const m of src.matchAll(/^\s*import\s+(?:type\s+)?(?:[^"'\n]*?\s+from\s+)?["']([^"']+)["']/gm)) {
      const spec = m[1];
      if (spec.startsWith(".") || spec.startsWith("node:")) continue;
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      assert(name in allDeps, `${f} imports undeclared package ${name}`);
    }
  }
  if (/["']@eslint\/eslintrc["']/.test(read("eslint.config.mjs"))) {
    assert("@eslint/eslintrc" in devDeps, "@eslint/eslintrc (FlatCompat) imported but not a declared devDependency");
  }
});

await check("packageManager pinned exactly to pnpm; engines node 22", () => {
  assert(/^pnpm@\d+\.\d+\.\d+$/.test(pkg.packageManager ?? ""), `packageManager=${pkg.packageManager}`);
  assert(/22/.test(pkg.engines?.node ?? ""), `engines.node=${pkg.engines?.node}`);
});

await check("pnpm-lock.yaml importer specifiers match package.json exactly", () => {
  const lock = read("pnpm-lock.yaml");
  const imp = lock.split(/\n {2}\.:\n/)[1]?.split(/\n\S/)[0];
  assert(imp, "no root importer in lockfile");
  const specs = {};
  for (const m of imp.matchAll(/\n {6}'?([^'\n:]+)'?:\n {8}specifier: (.+)/g)) specs[m[1]] = m[2].trim();
  assert(isDeepStrictEqual(Object.keys(specs).sort(), Object.keys(allDeps).sort()), `lock importers ${Object.keys(specs)} != package.json`);
  for (const [k, v] of Object.entries(allDeps)) assert(specs[k] === v, `${k}: lock ${specs[k]} != ${v}`);
  assert(!/(tarball:|git\+|github:|codeload\.)/.test(lock), "lockfile resolves a git/URL source");
});

await check("T1.8 scripts: dev build start lint typecheck test e2e sql:test", () => {
  const want = { dev: "next dev", build: "next build", start: "next start", lint: "eslint .", typecheck: "tsc --noEmit", test: "vitest run", e2e: "playwright test", "sql:test": "python -m pytest -q" };
  for (const [k, v] of Object.entries(want)) assert(pkg.scripts?.[k] === v, `scripts.${k}=${pkg.scripts?.[k]} want ${v}`);
});

// ---------- §2.1 environment ----------
await check(`§2.1 no ${PUBLIC_PREFIX}* anywhere in the repo (code, config, env, docs)`, () => {
  const hits = FILES.filter((f) => f !== SELF && TEXT_EXT.test(f) && read(f).includes(PUBLIC_PREFIX));
  assert(hits.length === 0, `found in: ${hits}`);
});

await check(`§2.1/§2.2 ${SERVICE_KEY} only in .env.example, lib/env.ts, lib/supabase/admin.ts (rule holds for future code)`, () => {
  // Plan line 527: referenced only in lib/env.ts and lib/supabase/admin.ts. Docs (*.md) and tests may name it.
  const allowed = new Set([".env.example", "lib/env.ts", "lib/supabase/admin.ts"]);
  const code = /\.(ts|tsx|js|jsx|mjs|cjs|json|ya?ml|toml)$|^\.env/;
  const hits = FILES.filter(
    (f) => f !== SELF && !allowed.has(f) && !/^(tests|e2e|scripts)\//.test(f) && !f.endsWith(".md") && code.test(f) && read(f).includes(SERVICE_KEY),
  );
  assert(hits.length === 0, `referenced outside the allow-list: ${hits}`);
  for (const d of ["app", "components"]) {
    const inDir = FILES.filter((f) => f.startsWith(`${d}/`) && read(f).includes(SERVICE_KEY));
    assert(inDir.length === 0, `${d}/ must never reference it: ${inDir}`);
  }
});

function parseEnv(text) {
  const vars = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    assert(m, `malformed .env.example line: ${raw}`);
    vars.push([m[1], m[2]]);
  }
  return vars;
}

await check("§2.1 .env.example lists exactly the admin variables, each once", () => {
  const names = parseEnv(read(".env.example")).map(([k]) => k);
  const want = ["SUPABASE_URL", "SUPABASE_ANON_KEY", SERVICE_KEY, "CSRF_SECRET", "FIELD_ASSIST_DATA_KEY", "FIELD_ASSIST_HASH_KEY", "GEMINI_API_KEY", "GEMINI_MODEL"];
  assert(new Set(names).size === names.length, `duplicate keys: ${names}`);
  assert(isDeepStrictEqual([...names].sort(), [...want].sort()), `got ${names}`);
  for (const old of ["SESSION_SECRET", "COOKIE_SECURE"]) assert(!names.includes(old), `${old} is a Python-era variable`);
});

await check("§2.1 every value in .env.example is empty (no secret or default committed)", () => {
  const filled = parseEnv(read(".env.example")).filter(([, v]) => v.trim() !== "");
  assert(filled.length === 0, `non-empty: ${filled.map(([k]) => k)}`);
});

await check("§2.1 GEMINI_API_KEY and GEMINI_MODEL are marked optional and documented", () => {
  const text = read(".env.example");
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.startsWith("GEMINI_"));
  const comments = lines.slice(0, idx).filter((l) => l.startsWith("#")).join("\n");
  assert(/optional/i.test(comments), "no 'optional' comment before GEMINI_* lines");
  assert(comments.includes("^[a-z0-9][a-z0-9.\\-]{0,63}$"), "GEMINI_MODEL pattern not documented");
  assert(/GEMINI_API_KEY/.test(read("README.md")) && /optional/i.test(read("README.md")), "README does not say GEMINI_* is optional");
});

// ---------- .gitignore ----------
function ignored(p) {
  const r = run("git", ["check-ignore", "-q", "--no-index", p], { shell: false });
  assert(r.status === 0 || r.status === 1, `git check-ignore failed for ${p}: ${r.stderr}`);
  return r.status === 0;
}
await check(".gitignore ignores secrets and build output (git check-ignore)", () => {
  const must = [".env", ".env.local", ".env.production", ".env.development.local", "node_modules", "node_modules/next/package.json", ".next", ".next/standalone/server.js", "test-results", "test-results/screens/mobile/a.png", "playwright-report", "playwright-report/index.html", "release.jks", "android/app/upload.jks", "upload.keystore", "next-env.d.ts", "tsconfig.tsbuildinfo", ".venv", ".pytest_cache", "tests/last-run.log"];
  const leak = must.filter((p) => !ignored(p));
  assert(leak.length === 0, `not ignored: ${leak}`);
});
await check(".gitignore does not ignore .env.example or scaffold sources", () => {
  const keep = [".env.example", "package.json", "pnpm-lock.yaml", "next.config.ts", "eslint.config.mjs", "tsconfig.json", "pytest.ini", "requirements-sql.txt", "supabase/migrations/001_schema.sql", "tests/test_schema_sql.py", "tests/sql/test_x.py", "README.md", "app/page.tsx", "lib/env.ts", "scripts/check-scaffold.mjs"];
  const hidden = keep.filter((p) => ignored(p));
  assert(hidden.length === 0, `wrongly ignored: ${hidden}`);
});
await check("no .env / .env.local is tracked or staged", () => {
  const r = run("git", ["ls-files", "--cached", "--", ".env", ".env.*"], { shell: false });
  const tracked = r.stdout.split(/\r?\n/).filter((l) => l && l !== ".env.example");
  assert(tracked.length === 0, `tracked: ${tracked}`);
});

// ---------- Python retired, SQL suite kept ----------
await check("T1.8 Python app retired: no .py except tests/test_schema_*.py and tests/sql/**", () => {
  const py = FILES.filter((f) => f.endsWith(".py") && !/^tests\/test_schema_[^/]+\.py$/.test(f) && !f.startsWith("tests/sql/"));
  assert(py.length === 0, `leftover Python: ${py}`);
  for (const f of ["pyproject.toml", "requirements.txt", "tests/test_smoke.py", "tests/test_admin_skeleton_edge.py", "app/templates", "app/static", "app/main.py", "app/asgi.py"]) {
    assert(!exists(f), `${f} must be deleted`);
  }
  const jinja = FILES.filter((f) => /\.(html|jinja2?)$/.test(f) && f.startsWith("app/"));
  assert(jinja.length === 0, `templates left: ${jinja}`);
});
await check("T1.8 SQL suite kept: supabase/**, tests/test_schema_*.py, pytest.ini, requirements-sql.txt", () => {
  for (const f of ["pytest.ini", "requirements-sql.txt", "tests/test_schema_sql.py", "tests/test_schema_edge.py"]) assert(exists(f), `${f} missing`);
  const sql = FILES.filter((f) => /^supabase\/migrations\/.+\.sql$/.test(f));
  assert(sql.length > 0 && sql.every((f) => read(f).trim().length > 0), "supabase/migrations/*.sql missing or empty");
});
await check("T1.8 supabase/** and tests/sql/** untouched vs HEAD (no edits, no untracked files)", () => {
  const r = run("git", ["status", "--porcelain", "--untracked-files=all", "--", "supabase", "tests/sql", "tests/test_schema_sql.py", "tests/test_schema_edge.py"], { shell: false });
  assert(r.status === 0, r.stderr);
  assert(r.stdout.trim() === "", `changed:\n${r.stdout}`);
});
await check("requirements-sql.txt pins pglast and pytest with ==", () => {
  const lines = read("requirements-sql.txt").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  for (const l of lines) assert(/^[A-Za-z0-9_.-]+==\d+(\.\d+)*$/.test(l), `not pinned: ${l}`);
  const names = lines.map((l) => l.split("==")[0].toLowerCase());
  for (const n of ["pglast", "pytest"]) assert(names.includes(n), `${n} missing`);
});
await check("pytest.ini: testpaths, live marker, addopts -m \"not live\"", () => {
  const ini = read("pytest.ini");
  assert(/^\[pytest\]/m.test(ini), "no [pytest] section");
  const tp = /^testpaths\s*=\s*(.+)$/m.exec(ini)?.[1].trim().split(/\s+/);
  assert(isDeepStrictEqual(tp, ["tests/sql", "tests/test_schema_sql.py", "tests/test_schema_edge.py"]), `testpaths=${tp}`);
  assert(/^\s+live\b/m.test(ini) || /^markers\s*=\s*live\b/m.test(ini), "live marker not registered");
  assert(/^addopts\s*=\s*-m\s+"not live"\s*$/m.test(ini), "addopts must be -m \"not live\"");
});
await check("README 'SQL checks' section explains why they stay in Python (N-10)", () => {
  const md = read("README.md");
  const sec = md.split(/^## /m).find((s) => s.startsWith("SQL checks"));
  assert(sec, "no '## SQL checks' section");
  assert(/N-10/.test(sec) && /pglast/.test(sec) && /Python/.test(sec), "section lacks the N-10 reason");
  assert(!/uvicorn|FastAPI|Jinja|pyproject/i.test(md), "README still documents the Python app");
});

// ---------- §2.5 next.config.ts ----------
const nextConfig = (await import(pathToFileURL(join(ROOT, "next.config.ts")).href)).default;
const STATIC = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};
// Next's path-to-regexp: a "/(regex)" source matches the whole pathname.
const sourceMatches = (source, path) => {
  if (source === "/:path*") return true;
  return new RegExp(`^${source}$`).test(path);
};
const rules = await nextConfig.headers();
const headersFor = (path) => {
  const h = {};
  for (const r of rules) if (sourceMatches(r.source, path)) for (const { key, value } of r.headers) h[key] = value;
  return h;
};

await check("§2.5 next.config: output standalone, poweredByHeader false", () => {
  assert(nextConfig.output === "standalone", `output=${nextConfig.output}`);
  assert(nextConfig.poweredByHeader === false, `poweredByHeader=${nextConfig.poweredByHeader}`);
});
await check("T1.8 next.config: experimental.serverActions.bodySizeLimit is \"100kb\" (admin, not field 22mb)", () => {
  assert(nextConfig.experimental?.serverActions?.bodySizeLimit === "100kb", JSON.stringify(nextConfig.experimental));
});
await check("§2.5/N-12 next.config: images.remotePatterns empty, no domains/loader escape hatch", () => {
  assert(Array.isArray(nextConfig.images?.remotePatterns) && nextConfig.images.remotePatterns.length === 0, "remotePatterns not []");
  assert(!nextConfig.images?.domains?.length, "images.domains set");
  assert(!nextConfig.images?.unoptimized && !nextConfig.images?.loaderFile, "custom image loader set");
});
await check("§2.5 the six static headers with exact admin values on every path", () => {
  for (const p of ["/", "/employees", "/visits/123", "/_next/static/chunks/a.js", "/icons/192.png", "/api/x"]) {
    const h = headersFor(p);
    for (const [k, v] of Object.entries(STATIC)) assert(h[k] === v, `${p}: ${k}=${h[k]} want ${v}`);
  }
});
await check("§2.5 admin values, not field values (Referrer-Policy, Permissions-Policy)", () => {
  const h = headersFor("/");
  assert(h["Referrer-Policy"] !== "same-origin", "field Referrer-Policy used");
  assert(!/\(self\)/.test(h["Permissions-Policy"]), "field Permissions-Policy used");
});
await check("§2.5 no duplicate header keys within a rule; no CSP or X-Powered-By in next.config", () => {
  for (const r of rules) {
    const keys = r.headers.map((h) => h.key.toLowerCase());
    assert(new Set(keys).size === keys.length, `duplicate keys in ${r.source}`);
    assert(!keys.includes("content-security-policy"), "CSP belongs in middleware (nonce)");
    assert(!keys.includes("x-powered-by"), "X-Powered-By set");
  }
});
await check("§2.5 Cache-Control no-store everywhere except /_next/static and /icons", () => {
  for (const p of ["/", "/employees", "/reports/2026-12-02", "/_next/image", "/_next/data/x.json", "/api/ping", "/login"]) {
    assert(headersFor(p)["Cache-Control"] === "no-store", `${p} lacks no-store`);
  }
  // Tightened exclusion (?!_next/static/|icons(?:/|$)): look-alike routes still get no-store.
  for (const p of ["/icons-admin", "/iconsets", "/icons-admin/x", "/_next/staticfoo", "/_next/static"]) {
    assert(headersFor(p)["Cache-Control"] === "no-store", `${p} lacks no-store (exclusion too broad)`);
  }
  for (const p of ["/_next/static/chunks/main.js", "/_next/static/x", "/_next/static/css/a.css", "/icons/192.png", "/icons/x.png", "/icons"]) {
    assert(headersFor(p)["Cache-Control"] === undefined, `${p} must not be no-store`);
  }
});

await check("tsconfig: strict, noUncheckedIndexedAccess, @/* alias", () => {
  const ts = JSON.parse(read("tsconfig.json"));
  const o = ts.compilerOptions;
  assert(o.strict === true && o.noUncheckedIndexedAccess === true, "strict flags");
  assert(isDeepStrictEqual(o.paths?.["@/*"], ["./*"]), `paths=${JSON.stringify(o.paths)}`);
  assert(o.noEmit === true, "noEmit");
});

// ---------- §2.5 ESLint rules, proven with temp files ----------
const ESLINT = join(ROOT, "node_modules", "eslint", "bin", "eslint.js");
function lintFiles(files) {
  const r = spawnSync(process.execPath, [ESLINT, "--format", "json", "--no-warn-ignored", ...files], { cwd: ROOT, encoding: "utf8" });
  assert(r.stdout, `eslint produced no output: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
// Lint source as if it lived at `path` without touching disk (for fixed names like lib/log.ts,
// which a real file will occupy from T1.13 on).
function lintAs(path, source) {
  const r = spawnSync(process.execPath, [ESLINT, "--format", "json", "--stdin", "--stdin-filename", path], { cwd: ROOT, encoding: "utf8", input: source });
  assert(r.stdout, `eslint produced no output: ${r.stderr}`);
  return JSON.parse(r.stdout)[0];
}
// Per-process probe names so concurrent runs never collide; never overwrite an existing file;
// only remove directories this run created, and only if empty.
const TAG = `__scaffold_probe_${process.pid}`;
const probe = (dir, ext) => `${dir}/${TAG}${ext}`;
function withTemp(files, fn) {
  const created = [];
  try {
    for (const [p, body] of Object.entries(files)) {
      const full = join(ROOT, p);
      let d = dirname(full);
      const dirs = [];
      while (!existsSync(d)) {
        dirs.unshift(d);
        d = dirname(d);
      }
      for (const nd of dirs) {
        mkdirSync(nd, { recursive: true });
        created.push([nd, "dir"]);
      }
      writeFileSync(full, body, { flag: "wx" });
      created.push([full, "file"]);
    }
    return fn();
  } finally {
    for (const [p, kind] of created.reverse()) {
      try {
        if (kind === "file") rmSync(p, { force: true });
        else rmdirSync(p);
      } catch {
        // directory now holds someone else's files: leave it
      }
    }
  }
}
const BAD = `export default function Probe() {
  console.log("x");
  return <div style={{ color: "red" }} dangerouslySetInnerHTML={{ __html: "<b>x</b>" }} />;
}
export function e(s: string) {
  console.error(s);
  eval(s);
  return new Function(s);
}
`;
const GOOD = `export default function Probe({ name }: { name: string }) {
  return <div className="p-4">{name}</div>;
}
`;
const LOG = `export function log(msg: string): void {
  console.log(msg);
}
`;
await check("§2.5 ESLint fails console.log, console.error, style prop, dangerouslySetInnerHTML, eval, new Function", () => {
  const res = withTemp({ [probe("app", "_bad.tsx")]: BAD }, () => lintFiles([probe("app", "_bad.tsx")]));
  const msgs = res[0].messages.filter((m) => m.severity === 2);
  const ids = msgs.map((m) => m.ruleId);
  for (const r of ["no-console", "react/forbid-dom-props", "react/no-danger", "no-eval", "no-new-func"]) assert(ids.includes(r), `${r} did not fire; got ${ids}`);
  assert(msgs.filter((m) => m.ruleId === "no-console").length === 2, "no-console must flag console.error as well as console.log");
});
await check("§2.5 ESLint also fires in components/ and lib/ (not only app/)", () => {
  const res = withTemp({ [probe("components", ".tsx")]: BAD, [probe("lib", ".ts")]: "export function f(){ console.log(1); }\n" }, () =>
    lintFiles([probe("components", ".tsx"), probe("lib", ".ts")]),
  );
  for (const f of res) assert(f.messages.some((m) => m.ruleId === "no-console" && m.severity === 2), `${f.filePath}: no-console did not fire`);
});
await check("§2.5 ESLint passes a clean component (rules are not blanket failures)", () => {
  const res = withTemp({ [probe("app", "_good.tsx")]: GOOD }, () => lintFiles([probe("app", "_good.tsx")]));
  assert(res[0].errorCount === 0, JSON.stringify(res[0].messages));
});
await check("§2.5 no-console is off only in lib/log.ts (lib/logger.ts still fails)", () => {
  const log = lintAs("lib/log.ts", LOG);
  const logger = lintAs("lib/logger.ts", LOG);
  assert(log.errorCount === 0, `lib/log.ts: ${JSON.stringify(log.messages)}`);
  assert(logger.messages.some((m) => m.ruleId === "no-console"), "lib/logger.ts must fail no-console");
});
await check("temp probe files were removed", () => {
  for (const p of ["app", "components", "lib"]) assert(!exists(p) || readdirSync(join(ROOT, p)).every((n) => !n.startsWith(TAG)), `${p} has leftovers`);
});

// ---------- gates ----------
if (SKIP_SLOW) {
  out("skip pnpm typecheck / pnpm lint / pytest (SKIP_SLOW=1)");
} else {
  await check("AC1 pnpm typecheck passes", () => {
    const r = run("pnpm", ["typecheck"]);
    assert(r.status === 0, (r.stdout + r.stderr).slice(-2000));
  });
  await check("AC1 pnpm lint passes", () => {
    const r = run("pnpm", ["lint"]);
    assert(r.status === 0, (r.stdout + r.stderr).slice(-2000));
  });
  await check("AC2 SQL pytest passes with tests/sql absent from testpaths", () => {
    assert(existsSync(PYTHON), `python not found: ${PYTHON} (set SQL_PYTHON)`);
    const r = run(PYTHON, ["-m", "pytest", "-q", "-p", "no:cacheprovider"], { shell: false });
    const text = r.stdout + r.stderr;
    assert(r.status === 0, text.slice(-2000));
    assert(/\d+ passed/.test(text), "no tests passed");
    assert(!/\berror/i.test(text.replace(/0 errors?/gi, "")), `errors in output:\n${text.slice(-1000)}`);
  });
  await check("AC2 pytest collects both schema files and deselects nothing unexpectedly", () => {
    const r = run(PYTHON, ["-m", "pytest", "--co", "-q", "-p", "no:cacheprovider"], { shell: false });
    assert(r.status === 0, (r.stdout + r.stderr).slice(-2000));
    for (const f of ["test_schema_sql.py", "test_schema_edge.py"]) assert(r.stdout.includes(f), `${f} not collected`);
  });
}

const failed = results.filter(([, ok]) => !ok);
out(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
