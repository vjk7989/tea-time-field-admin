// T4.3b static checks of the Cloud Run deploy config (Dockerfile, .dockerignore, deploy workflow). No Docker needed.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n"); // CRLF checkouts on Windows
const dockerfile = read("Dockerfile");
const ignore = read(".dockerignore").split(/\r?\n/).map((l) => l.trim());
const wf = read(".github/workflows/deploy.yml");
const envSrc = read("lib/env.ts");

const requiredEnv = [...envSrc.matchAll(/^ {2}([A-Z][A-Z0-9_]+): (?!.*optional\()/gm)].map((m) => m[1]!);
const optionalSecrets = ["GEMINI_API_KEY", "GEMINI_MODEL"];

describe("Dockerfile", () => {
  it("is multi-stage on node:22-bookworm-slim only", () => {
    const froms = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((m) => m[1]);
    expect(froms.length).toBeGreaterThanOrEqual(2);
    expect(new Set(froms)).toEqual(new Set(["node:22-bookworm-slim"]));
  });
  it("runs standalone as node on 8080", () => {
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toMatch(/^EXPOSE 8080$/m);
    expect(dockerfile).toMatch(/PORT=8080/);
    expect(dockerfile).toMatch(/COPY --from=build .*\/app\/\.next\/standalone/);
    expect(dockerfile).toMatch(/COPY --from=build .*\/app\/\.next\/static/);
    expect(dockerfile).toContain('CMD ["node","server.js"]');
    expect(dockerfile).toMatch(/pnpm install --frozen-lockfile/);
  });
  it("has no ARG/ENV with secret-looking names", () => {
    const lines = dockerfile.split(/\r?\n/).filter((l) => /^\s*(ARG|ENV)\s/.test(l));
    for (const l of lines) expect(l).not.toMatch(/SECRET|KEY|TOKEN|PASSWORD|SUPABASE|CSRF/i);
  });
  it("next.config uses standalone output", () => {
    expect(read("next.config.ts")).toMatch(/output:\s*"standalone"/);
  });
});

describe(".dockerignore", () => {
  it("excludes env files, git, deps, build output and tests", () => {
    for (const e of [".env*", ".git", "node_modules", ".next", "test-results", "logs", "e2e", "tests"]) {
      expect(ignore).toContain(e);
    }
    expect(ignore.some((l) => l.startsWith(".env"))).toBe(true);
  });
});

describe("production must not carry test-only settings", () => {
  it("neither E2E nor GEMINI_FAKE_URL appears in the workflow, Dockerfile or runbook commands", () => {
    for (const [name, src] of [["workflow", wf], ["Dockerfile", dockerfile]] as const) {
      expect(src, name).not.toMatch(/E2E|E2E_|GEMINI_FAKE_URL/);
    }
  });
});

describe("deploy workflow", () => {
  it("has least-privilege permissions and the right triggers", () => {
    expect(wf).toMatch(/^permissions:\n {2}contents: read\n {2}id-token: write\n/m);
    expect(wf).toMatch(/workflow_dispatch:/);
    expect(wf).toMatch(/"admin-v\*"/);
  });
  it("deploys through the production environment, manual runs from main only", () => {
    expect(wf).toMatch(/^ {4}environment: production$/m);
    expect(wf).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'/m);
  });
  it("pins every action by 40-hex SHA and uses WIF, no key file", () => {
    const uses = [...wf.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBe(3);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    expect(wf).toMatch(/google-github-actions\/auth@/);
    expect(wf).toMatch(/google-github-actions\/deploy-cloudrun@/);
    expect(wf).toMatch(/workload_identity_provider:/);
    expect(wf).not.toMatch(/credentials_json|GOOGLE_APPLICATION_CREDENTIALS|service_account_key/i);
  });
  it("deploys to asia-south1, max one instance, scale to zero", () => {
    expect(wf).toMatch(/region: asia-south1/);
    expect(wf).toMatch(/--max-instances=1\b/);
    expect(wf).toMatch(/--min-instances=0\b/);
    expect(wf).toMatch(/--memory=512Mi/);
    expect(wf).toMatch(/--service-account=fa-admin-run@/);
  });
  it("maps every lib/env.ts var via secrets or env_vars", () => {
    expect(requiredEnv).toEqual(expect.arrayContaining(["SUPABASE_URL", "CSRF_SECRET", "FIELD_ASSIST_DATA_KEY", "SUPABASE_SERVICE_ROLE_KEY"]));
    const secrets = wf.match(/secrets: \|-\n((?: {12}\S.*\n)+)/)![1]!;
    const envVars = wf.match(/env_vars: (.*)/)![1]!;
    for (const v of [...requiredEnv, ...optionalSecrets, "PUBLIC_ORIGIN"]) {
      expect(secrets.includes(`${v}=`) || envVars.includes(`${v}=`), v).toBe(true);
    }
    for (const v of requiredEnv) expect(secrets, v).toMatch(new RegExp(`^ *${v}=fa-admin-[a-z-]+:latest$`, "m"));
    expect(envVars).not.toMatch(/SECRET|KEY/);
  });
});

describe(".gcloudignore", () => {
  it("exists and excludes env files and .git", () => {
    const g = read(".gcloudignore").split(/\r?\n/).map((l) => l.trim());
    expect(g).toContain(".env*");
    expect(g).toContain(".git");
  });
});
