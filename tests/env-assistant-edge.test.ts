// T3.7b edge cases: blank keys, unsafe models, header-injection keys, bundle exposure.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { assistantEnabled, env } = await import("@/lib/env");

const k32 = Buffer.alloc(32, 7).toString("base64");
const base = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "svc",
  CSRF_SECRET: k32,
  FIELD_ASSIST_DATA_KEY: k32,
  FIELD_ASSIST_HASH_KEY: k32,
};
const KEY = "AIza-edge-canary-7f3a9c";
const MODEL = "gemini-2.5-flash";

const errOf = (src: Record<string, string | undefined>) => {
  try {
    env(src);
  } catch (e) {
    return e as Error;
  }
  return null;
};

describe("AC2: blank key counts as unset", () => {
  it.each([" ", "\t", "\n", "\r\n", " \t \n ", " ", " ", "﻿"])("key %j is unset (off, no error even with no model)", (k) => {
    const src = { ...base, GEMINI_API_KEY: k };
    expect(errOf(src)).toBeNull();
    expect(assistantEnabled(src)).toBe(false);
    expect(env(src).GEMINI_API_KEY).toBeUndefined();
  });
  it("blank key plus an invalid model still errors on the model (model is validated independently)", () => {
    const e = errOf({ ...base, GEMINI_API_KEY: "  ", GEMINI_MODEL: "Bad/Model" });
    expect(e?.message).toBe("Missing or invalid env: GEMINI_MODEL");
  });
  it("blank model with no key is fine and off", () => {
    expect(assistantEnabled({ ...base, GEMINI_MODEL: "  \t" })).toBe(false);
  });
  it("surrounding whitespace on a real key is trimmed, not kept", () => {
    expect(env({ ...base, GEMINI_API_KEY: `  ${KEY}\n`, GEMINI_MODEL: MODEL }).GEMINI_API_KEY).toBe(KEY);
  });
  it("surrounding whitespace on a valid model is trimmed and accepted", () => {
    expect(env({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: ` ${MODEL}\n` }).GEMINI_MODEL).toBe(MODEL);
  });
});

describe("AC1: key set, model missing or invalid → error naming GEMINI_MODEL only", () => {
  const bad = [
    "GEMINI-2.5-FLASH",
    "gemini-2.5-Flash",
    "models/gemini-2.5-flash",
    "a/b",
    "a\b",
    "..",
    "../gemini",
    "x..y",
    "gemini..flash",
    "a".repeat(65),
    "gemini-2.5-flash:generateContent?key=AIza-injected",
    "gemini:generateContent",
    "gemini?key=1",
    "gemini#frag",
    "gemini%2f..",
    "gemini 2",
    "gemini\n2",
    ".gemini",
    "-gemini",
    "gemini_2",
    "gémini",
  ];
  it.each(bad)("model %j is rejected without echoing the value", (m) => {
    const e = errOf({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: m });
    expect(e).not.toBeNull();
    expect(e!.message).toBe("Missing or invalid env: GEMINI_MODEL");
    expect(String(e)).not.toContain(KEY);
    expect(e!.stack ?? "").not.toContain(KEY);
    if (m.trim().length > 2) expect(e!.message).not.toContain(m.trim());
  });
  it("64 chars is the upper boundary (accepted), 65 rejected", () => {
    expect(env({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: "a".repeat(64) }).GEMINI_MODEL).toHaveLength(64);
    expect(errOf({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: "a".repeat(65) })?.message).toMatch(/GEMINI_MODEL$/);
  });
  it("1 char is the lower boundary (accepted)", () => {
    expect(assistantEnabled({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: "g" })).toBe(true);
  });
  it.each(["gemini-2.5-flash", "gemini-2.0-flash-001", "0", "a.b-c"])("valid model %j enables the assistant", (m) => {
    expect(assistantEnabled({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: m })).toBe(true);
  });
  it("an invalid model without a key is still a startup error (no silent acceptance)", () => {
    expect(errOf({ ...base, GEMINI_MODEL: "a/b" })?.message).toBe("Missing or invalid env: GEMINI_MODEL");
  });
  it("combined with another bad var, the error names both and no values", () => {
    const e = errOf({ ...base, CSRF_SECRET: "nope", GEMINI_API_KEY: KEY, GEMINI_MODEL: "A/B" });
    expect(e?.message).toContain("GEMINI_MODEL");
    expect(e?.message).toContain("CSRF_SECRET");
    expect(e?.message).not.toContain(KEY);
    expect(e?.message).not.toContain("A/B");
  });
  it("key set, model missing, in production with no PUBLIC_ORIGIN: still fails closed", () => {
    expect(errOf({ ...base, NODE_ENV: "production", GEMINI_API_KEY: KEY })).not.toBeNull();
  });
});

describe("key header injection", () => {
  it.each(["AIza\nX-Evil: 1", "AIza\r\nHost: evil", "AIza\u0000x", "AIza x"])("key %j with an internal control char or space is rejected at startup naming GEMINI_API_KEY", (k) => {
    const e = errOf({ ...base, GEMINI_API_KEY: k, GEMINI_MODEL: MODEL });
    expect(e?.message).toBe("Missing or invalid env: GEMINI_API_KEY");
    expect(String(e)).not.toContain("AIza");
  });
});

describe("AC3: bundle exposure", () => {
  const ROOT = join(__dirname, "..");
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) {
        if (f !== "node_modules" && f !== ".next" && f !== ".git") walk(p, out);
      } else out.push(p);
    }
    return out;
  };
  it("no 'use client' module imports lib/gemini or lib/env (source scan)", () => {
    const files = ["app", "components", "lib"]
      .map((d) => join(ROOT, d))
      .filter(existsSync)
      .flatMap((d) => walk(d))
      .filter((f) => /\.(tsx?|jsx?|mjs)$/.test(f));
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      if (!/^\s*["']use client["']/.test(src)) continue;
      expect(src, f).not.toMatch(/from\s+["'][^"']*lib\/gemini["']/);
      expect(src, f).not.toMatch(/from\s+["'][^"']*lib\/env["']/);
      expect(src, f).not.toContain("GEMINI_");
    }
  });
  it("lib/gemini.ts is server-only", () => {
    expect(readFileSync(join(ROOT, "lib", "gemini.ts"), "utf8")).toMatch(/^import "server-only";/);
  });
  const staticDir = join(ROOT, ".next", "static");
  it.skipIf(!existsSync(staticDir))("no Gemini endpoint, header name or env name in client chunks", () => {
    for (const f of walk(staticDir)) {
      const t = readFileSync(f, "latin1");
      for (const needle of ["GEMINI_API_KEY", "GEMINI_MODEL", "generativelanguage.googleapis.com", "x-goog-api-key", "canary-gemini-key"]) {
        expect(t.includes(needle), `${needle} in ${f}`).toBe(false);
      }
    }
  });
});
