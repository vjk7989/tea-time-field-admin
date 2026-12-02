// Run after `pnpm build`. The build-output check skips only when there is no build output.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const NAMES = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "CSRF_SECRET",
  "FIELD_ASSIST_DATA_KEY",
  "FIELD_ASSIST_HASH_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
];

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) {
      if (f !== "node_modules" && f !== ".next") walk(p, out);
    } else out.push(p);
  }
  return out;
}

const staticDir = join(ROOT, ".next", "static");
const built = existsSync(staticDir);

describe("bundle secrets", () => {
  it.skipIf(!built)("no env name or secret value in .next/static or prerendered html", () => {
    const files = walk(staticDir);
    const app = join(ROOT, ".next", "server", "app");
    if (existsSync(app)) files.push(...walk(app).filter((f) => f.endsWith(".html")));
    expect(files.length).toBeGreaterThan(0);
    const values = [...NAMES.map((n) => process.env[n]), "canary-anon-key", "canary-gemini-key-0123456789"].filter((v): v is string => !!v && v.length >= 8);
    for (const f of files) {
      const text = readFileSync(f, "latin1");
      for (const n of NAMES) expect(text.includes(n), `${n} in ${f}`).toBe(false);
      for (const v of values) expect(text.includes(v), `a secret value in ${f}`).toBe(false);
    }
  });

  it("no public-prefixed env, and the service-role key only in lib/env.ts and lib/supabase/admin.ts", () => {
    const src = ["app", "components", "lib", "middleware.ts", "instrumentation.ts"].flatMap((p) => {
      const full = join(ROOT, p);
      return existsSync(full) ? (statSync(full).isDirectory() ? walk(full) : [full]) : [];
    });
    for (const f of src.filter((f) => /\.(ts|tsx)$/.test(f))) {
      const text = readFileSync(f, "utf8");
      expect(text.includes("NEXT_" + "PUBLIC_"), f).toBe(false);
      const allowed = /(^|\/)lib\/(env|supabase\/admin)\.ts$/.test(f.replaceAll("\\", "/"));
      if (!allowed) expect(text.includes("SERVICE" + "_ROLE"), f).toBe(false);
    }
  });
});
