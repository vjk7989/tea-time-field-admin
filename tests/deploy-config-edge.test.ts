// T4.3b edge cases for the Cloud Run deploy config. Static only (no Docker daemon).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const dockerfile = read("Dockerfile");
const ignoreLines = read(".dockerignore")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"));
const wf = read(".github/workflows/deploy.yml");
const readme = read("README.md");
const envSrc = read("lib/env.ts");
const pkg = JSON.parse(read("package.json")) as { packageManager?: string };

// Dockerfile split into stages: { name, lines }.
const stages = dockerfile
  .split(/^(?=FROM\s)/m)
  .filter((s) => /^FROM\s/.test(s))
  .map((body) => ({ name: body.match(/^FROM\s+\S+(?:\s+AS\s+(\S+))?/i)![1] ?? "", body }));
const runtime = stages[stages.length - 1]!;

const instr = (body: string) =>
  body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

// Mirrors .dockerignore semantics closely enough for the patterns used here (glob * and ! negation, last match wins).
function ignored(path: string): boolean {
  let hit = false;
  for (const raw of ignoreLines) {
    const neg = raw.startsWith("!");
    const pat = (neg ? raw.slice(1) : raw).replace(/^\/+|\/+$/g, "");
    const re = new RegExp(
      "^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*") + "(/.*)?$",
    );
    if (re.test(path)) hit = !neg; // Docker matches from the context root (no basename fallback, unlike .gitignore)
  }
  return hit;
}

const requiredEnv = [...envSrc.matchAll(/^ {2}([A-Z][A-Z0-9_]+): (?!.*optional\()/gm)].map((m) => m[1]!);
const optionalSecrets = ["GEMINI_API_KEY", "GEMINI_MODEL"];
const secretsBlock = wf.match(/secrets: \|-?\n((?: {12}\S.*\n?)+)/)?.[1] ?? "";
const secretPairs = secretsBlock
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l) => l.split("=") as [string, string]);
const envVarsLine = wf.match(/env_vars:\s*(.*)/)?.[1] ?? "";
const envVarNames = envVarsLine
  .split(/,(?![^{]*\})/)
  .map((p) => p.trim().split("=")[0]!)
  .filter(Boolean);

describe("Dockerfile edges", () => {
  it("has at least 3 stages and a final runtime stage", () => {
    expect(stages.length).toBeGreaterThanOrEqual(3);
    expect(runtime.name.toLowerCase()).toBe("runtime");
  });

  it("runtime stage never copies the build context (no COPY . . / ADD)", () => {
    for (const l of instr(runtime.body)) {
      if (/^(COPY|ADD)\s/i.test(l)) expect(l, l).toMatch(/--from=/);
      expect(l).not.toMatch(/^ADD\s/i);
    }
  });

  it("runtime stage carries no pnpm store, node_modules copy or source dirs", () => {
    const copies = instr(runtime.body).filter((l) => /^COPY\s/i.test(l));
    expect(copies.length).toBe(3);
    for (const c of copies) {
      expect(c).not.toMatch(/node_modules|\.pnpm-store|pnpm\/store|\/app\/(app|lib|components|tests|e2e)\b/);
      expect(c).toMatch(/\/app\/(\.next\/standalone|\.next\/static|public)\s/);
    }
    expect(runtime.body).not.toMatch(/corepack|pnpm/);
  });

  it("has no build-arg (ARG) at all and no secret-named ENV in any stage", () => {
    expect(dockerfile).not.toMatch(/^\s*ARG\s/im);
    expect(dockerfile).not.toMatch(/--mount=type=secret/);
    for (const l of instr(dockerfile).filter((x) => /^ENV\s/i.test(x))) {
      for (const v of requiredEnv) expect(l, v).not.toContain(v);
      expect(l).not.toMatch(/SECRET|KEY|TOKEN|PASSWORD/i);
    }
  });

  it("does not copy any .env file explicitly", () => {
    expect(dockerfile).not.toMatch(/COPY[^\n]*\.env/);
  });

  it("USER node comes after the last COPY/RUN and before CMD (runtime stage)", () => {
    const ls = instr(runtime.body);
    const user = ls.findIndex((l) => /^USER\s+node$/.test(l));
    const cmd = ls.findIndex((l) => /^CMD\s/.test(l));
    const lastRun = ls.map((l, i) => (/^RUN\s/.test(l) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(user).toBeGreaterThan(-1);
    expect(user).toBeLessThan(cmd);
    expect(user).toBeGreaterThan(lastRun);
    expect(ls.filter((l) => /^USER\s/.test(l))).toEqual(["USER node"]);
  });

  it("CMD is exec form, single and last", () => {
    const ls = instr(runtime.body);
    expect(ls.filter((l) => /^CMD\s/.test(l))).toEqual(['CMD ["node","server.js"]']);
    expect(ls.at(-1)).toMatch(/^CMD\s/);
    expect(dockerfile).not.toMatch(/^ENTRYPOINT\s/m);
  });

  it("HEALTHCHECK, if present, is a valid exec-form or NONE on port 8080", () => {
    const hc = instr(dockerfile).filter((l) => /^HEALTHCHECK\s/i.test(l));
    expect(hc.length).toBeLessThanOrEqual(1);
    for (const l of hc) expect(l).toMatch(/^HEALTHCHECK\s+(NONE|(--\S+\s+)*CMD\s+.*8080)/);
  });

  it("corepack pins pnpm to package.json packageManager", () => {
    // Without a pin, corepack fetches whatever pnpm is current at build time (non-reproducible).
    expect(pkg.packageManager, "package.json packageManager").toMatch(/^pnpm@\d+\.\d+\.\d+/);
    const pinnedInDockerfile = /corepack (prepare|install)|COREPACK_/.test(dockerfile);
    expect(pinnedInDockerfile || /^pnpm@/.test(pkg.packageManager ?? "")).toBe(true);
  });

  it("copies the manifest and lockfile before install (layer cache), source only after", () => {
    const deps = instr(stages[0]!.body);
    const copyLock = deps.findIndex((l) => /^COPY\s.*pnpm-lock\.yaml/.test(l));
    const install = deps.findIndex((l) => /pnpm install --frozen-lockfile/.test(l));
    expect(copyLock).toBeGreaterThan(-1);
    expect(copyLock).toBeLessThan(install);
    expect(deps.some((l) => /^COPY\s+\.\s+\./.test(l))).toBe(false);
    expect(deps[copyLock]).toMatch(/package\.json/);
  });

  it("every stage uses the same pinned base (no :latest, no other node major)", () => {
    for (const s of stages) expect(s.body).toMatch(/^FROM node:22-bookworm-slim\b/);
    expect(dockerfile).not.toMatch(/:latest\b/);
  });
});

describe(".dockerignore edges", () => {
  it.each([
    ".env",
    ".env.local",
    ".env.production",
    ".git",
    ".git/config",
    "logs",
    "logs/x.log",
    "test-results",
    ".next",
    ".next/cache/x",
    "node_modules",
    "node_modules/.pnpm/x",
    "e2e",
    "e2e/a.spec.ts",
    "tests",
    "tests/deploy-config.test.ts",
    "tsconfig.tsbuildinfo",
  ])("excludes %s", (p) => {
    expect(ignored(p)).toBe(true);
  });

  it.each(["server.pem", "certs/tls.key", "sa.json.key"])("excludes private key material %s", (p) => {
    expect(ignored(p), `${p} would enter the build context`).toBe(true);
  });

  it("excludes the .claude folder", () => {
    expect(ignored(".claude"), ".claude would enter the build context").toBe(true);
    expect(ignored(".claude/settings.local.json")).toBe(true);
  });

  it("keeps what the build needs", () => {
    for (const p of ["package.json", "pnpm-lock.yaml", "next.config.ts", "app/page.tsx", "lib/env.ts", "Dockerfile"]) {
      expect(ignored(p), p).toBe(false);
    }
  });

  it(".env.example is only re-included if the Dockerfile references it", () => {
    const reincluded = ignoreLines.includes("!.env.example");
    expect(reincluded).toBe(/\.env\.example/.test(dockerfile));
  });

  it("has no duplicate entries", () => {
    expect(new Set(ignoreLines).size).toBe(ignoreLines.length);
  });
});

describe("workflow edges", () => {
  const onBlock = wf.match(/^on:\n((?: {2}.*\n|\n)+)/m)?.[1] ?? "";

  it("has no pull_request / pull_request_target / schedule / branch push trigger", () => {
    expect(wf).not.toMatch(/pull_request_target/);
    expect(wf).not.toMatch(/^\s*pull_request\s*:/m);
    expect(onBlock).not.toMatch(/schedule|branches|workflow_run|repository_dispatch/);
  });

  it("tag pattern is admin-v* only", () => {
    const tags = [...onBlock.matchAll(/^\s+- "?([^"\n]+)"?$/gm)].map((m) => m[1]);
    expect(tags).toEqual(["admin-v*"]);
    expect(onBlock).toMatch(/^ {2}workflow_dispatch:/m);
  });

  it("every uses: is owner/repo@40-hex with a version comment", () => {
    const uses = [...wf.matchAll(/uses:\s*(.*)$/gm)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+(\.\d+){0,2}$/);
  });

  it("pins the agreed majors: checkout v4, auth v2, deploy-cloudrun v2", () => {
    expect(wf).toMatch(/actions\/checkout@[0-9a-f]{40} # v4\b/);
    expect(wf).toMatch(/google-github-actions\/auth@[0-9a-f]{40} # v2\b/);
    expect(wf).toMatch(/google-github-actions\/deploy-cloudrun@[0-9a-f]{40} # v2\b/);
  });

  it("no run: step echoes or references secrets.*", () => {
    const runs = [...wf.matchAll(/run:\s*\|?-?\s*\n?((?:.*\n?)*?)(?=\n\s*-\s|\n\S|$)/g)].map((m) => m[0]);
    for (const r of runs) expect(r).not.toMatch(/secrets\./);
    expect(wf).not.toMatch(/\$\{\{\s*secrets\./);
  });

  it("permissions are exactly contents:read + id-token:write, nothing broader", () => {
    const perms = [...wf.matchAll(/^(\s*)permissions:\s*(.*)$/gm)];
    expect(perms.length).toBeGreaterThan(0);
    expect(wf).not.toMatch(/write-all|read-all/);
    const granted = [...wf.matchAll(/^\s+([a-z-]+):\s*(read|write|none)\s*$/gm)].map((m) => `${m[1]}:${m[2]}`);
    expect(granted.sort()).toEqual(["contents:read", "id-token:write"]);
  });

  it("concurrency is set and does not cancel an in-flight deploy", () => {
    expect(wf).toMatch(/^concurrency:\n {2}group: \S+/m);
    expect(wf).toMatch(/cancel-in-progress: false/);
  });

  it("deploys fa-admin with --allow-unauthenticated (app does its own auth)", () => {
    expect(wf).toMatch(/^\s+service: fa-admin$/m);
    expect(wf).toMatch(/--allow-unauthenticated\b/);
    expect(wf).not.toMatch(/--no-allow-unauthenticated/);
  });

  it("max instances is exactly 1, min exactly 0, region asia-south1, nothing else", () => {
    expect([...wf.matchAll(/--max-instances=(\d+)/g)].map((m) => m[1])).toEqual(["1"]);
    expect([...wf.matchAll(/--min-instances=(\d+)/g)].map((m) => m[1])).toEqual(["0"]);
    expect([...wf.matchAll(/region:\s*(\S+)/g)].map((m) => m[1])).toEqual(["asia-south1"]);
    expect(wf).not.toMatch(/--region=(?!asia-south1)/);
  });

  it("flags carry the remaining sizing from the AC", () => {
    for (const f of ["--memory=512Mi", "--cpu=1", "--concurrency=80"]) expect(wf).toContain(f);
  });

  it("auth inputs come from vars, never secrets or literals", () => {
    expect(wf).toMatch(/workload_identity_provider: \$\{\{ vars\.\w+ \}\}/);
    expect(wf).toMatch(/service_account: \$\{\{ vars\.\w+ \}\}/);
    expect(wf).not.toMatch(/projects\/\d{6,}/);
  });
});

describe("secrets mapping edges", () => {
  it("lib/env.ts has required vars (guard against an empty parse)", () => {
    expect(requiredEnv.length).toBeGreaterThanOrEqual(6);
  });

  it("every required env var maps to exactly one secret", () => {
    const names = secretPairs.map(([n]) => n);
    for (const v of requiredEnv) expect(names.filter((n) => n === v).length, v).toBe(1);
    expect(names.sort()).toEqual([...requiredEnv, ...optionalSecrets].sort());
  });

  it("no duplicate secret names or Secret Manager ids", () => {
    const ids = secretPairs.map(([, id]) => id!.split(":")[0]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, id] of secretPairs) expect(id).toMatch(/^fa-admin-[a-z0-9-]+:latest$/);
  });

  it("no secret name appears in env_vars; env_vars holds only PUBLIC_ORIGIN", () => {
    for (const v of [...requiredEnv, ...optionalSecrets]) expect(envVarNames, v).not.toContain(v);
    expect(envVarNames).toEqual(["PUBLIC_ORIGIN"]);
  });

  it("no --set-env-vars / --set-secrets in flags duplicating the inputs", () => {
    expect(wf).not.toMatch(/--set-env-vars|--update-env-vars|--set-secrets|--update-secrets/);
  });

  it("README manual deploy maps the same secrets as the workflow", () => {
    const m = readme.match(/--set-secrets=(\S+)/);
    expect(m).not.toBeNull();
    const readmePairs = m![1]!.split(",").map((p) => p.split("=") as [string, string]);
    expect(readmePairs.map((p) => p.join("=")).sort()).toEqual(secretPairs.map((p) => p.join("=")).sort());
    const rEnv = readme.match(/--set-env-vars=(\S+)/)![1]!;
    for (const v of [...requiredEnv, ...optionalSecrets]) expect(rEnv, v).not.toContain(v);
  });
});

describe("README admin edges", () => {
  it("has a Live setup section noting the assistant is off without GEMINI_*", () => {
    const live = readme.slice(readme.indexOf("## Live setup"));
    expect(readme).toContain("## Live setup");
    expect(live).toMatch(/assistant is off/);
    expect(live).toMatch(/T6\.1/);
  });
});

describe("README runbook edges", () => {
  const section = readme.slice(readme.indexOf("## Deploy to Cloud Run"));

  it("has the runbook section", () => {
    expect(readme).toContain("## Deploy to Cloud Run");
  });

  it("grants secretAccessor per secret, never at project level", () => {
    expect(section).toMatch(/gcloud secrets add-iam-policy-binding \$s .*roles\/secretmanager\.secretAccessor/);
    expect(section).not.toMatch(/projects add-iam-policy-binding[^\n]*secretAccessor/);
    const loopSecrets = [...section.matchAll(/for s in ([^;]+);/g)].map((m) => m[1]!.trim().split(/\s+/).sort());
    const wfIds = secretPairs.map(([, id]) => id!.split(":")[0]!).sort();
    expect(loopSecrets.length).toBeGreaterThanOrEqual(2);
    for (const l of loopSecrets) expect(l).toEqual(wfIds);
  });

  it("enables the four required APIs and creates repo fa in asia-south1", () => {
    for (const a of ["run", "artifactregistry", "secretmanager", "iamcredentials"]) {
      expect(section).toContain(`${a}.googleapis.com`);
    }
    expect(section).toMatch(/artifacts repositories create fa\b.*--location=asia-south1/);
  });

  it("WIF provider is restricted to the repo by an assertion.repository condition", () => {
    expect(section).toMatch(/--attribute-condition="assertion\.repository==/);
    expect(section).toMatch(/attribute\.repository=assertion\.repository/);
    expect(section).toMatch(/attribute\.repository\/\$REPO/);
  });

  it("notes the domain-mapping caveat for asia-south1", () => {
    expect(section).toMatch(/domain-mappings/);
    expect(section).toMatch(/unavailable in asia-south1|not available in asia-south1/);
    expect(section).toMatch(/load balancer/i);
  });

  it("has a post-deploy smoke test", () => {
    expect(section).toMatch(/[Ss]moke test/);
  });

  it("says no JSON key files and never puts secret values on the command line", () => {
    expect(section).toMatch(/No JSON key files/);
    expect(section).toMatch(/--data-file=-/);
    expect(section).not.toMatch(/--data-file=(?!-)\S/);
  });

  it("contains no real-looking keys, project numbers or emails", () => {
    expect(section).not.toMatch(/projects\/\d{6,}/);
    expect(section).not.toMatch(/\b\d{10,}\b/);
    expect(section).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
    expect(section).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);
    expect(section).not.toMatch(/-----BEGIN/);
    expect(section).not.toMatch(/(?<![\w/.-])[A-Za-z0-9+]{40,}={0,2}(?![\w/])/);
    expect(section).not.toMatch(/https:\/\/[a-z0-9]{20}\.supabase\.co/);
    expect(section).not.toMatch(/@(?!\$PROJECT|example)[a-z0-9-]+\.iam\.gserviceaccount\.com/);
  });
});

describe("repo presence", () => {
  it("files exist", () => {
    for (const f of ["Dockerfile", ".dockerignore", ".gcloudignore", ".github/workflows/deploy.yml", "README.md"]) expect(existsSync(f), f).toBe(true);
  });
});
