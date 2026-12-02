// T1.13 edge cases for the bundle-secret check (§2.1). Run after `pnpm build`; skips when there is no build output.
// tests/bundle-secrets.test.ts only checks values present in process.env at test time (plus the anon canary), so a
// run without the canary env would not look for the service canary. These tests check the literal canaries used by
// playwright.config.ts and the fake, and the server-only modules' own fingerprints.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_SERVICE_KEY } from "./fake-supabase/handler.ts";

const ROOT = join(__dirname, "..");
const staticDir = join(ROOT, ".next", "static");
const built = existsSync(staticDir);

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const clientFiles = () => {
  const files = walk(staticDir);
  const app = join(ROOT, ".next", "server", "app");
  if (existsSync(app)) files.push(...walk(app).filter((f) => /\.(html|rsc)$/.test(f)));
  return files;
};

describe.skipIf(!built)("bundle secrets edge (§2.1)", () => {
  it("every file under .next/static is crawled (js, css, json, media) and none contains a canary", () => {
    const files = clientFiles();
    expect(files.some((f) => f.endsWith(".js"))).toBe(true);
    const needles = ["canary-service-key", FAKE_SERVICE_KEY, "canary-anon-key"];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "latin1");
      for (const n of needles) if (text.includes(n)) hits.push(`${n} in ${f}`);
    }
    expect(hits).toEqual([]);
  });

  it("server-only modules are not in any client chunk (env.ts / admin.ts fingerprints absent)", () => {
    const fingerprints = ["Missing or invalid env", "SERVICE_ROLE", "persistSession:!1", "server-only", "CSRF_SECRET", "x-csrf-token"];
    const hits: string[] = [];
    for (const f of walk(staticDir)) {
      const text = readFileSync(f, "latin1");
      for (const n of fingerprints) if (text.includes(n)) hits.push(`${n} in ${f}`);
    }
    expect(hits).toEqual([]);
  });

  it("no NEXT_PUBLIC_ inlining artefacts in client chunks", () => {
    for (const f of walk(staticDir)) expect(readFileSync(f, "latin1").includes("NEXT_" + "PUBLIC_"), f).toBe(false);
  });
});
