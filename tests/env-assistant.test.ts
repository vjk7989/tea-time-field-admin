// T3.7b: optional Gemini env and the assistant switch.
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
const KEY = "AIza-secret-canary-value";

describe("assistant env", () => {
  it("is off and valid with neither variable", () => {
    expect(() => env(base)).not.toThrow();
    expect(assistantEnabled(base)).toBe(false);
  });
  it("refuses E2E or GEMINI_FAKE_URL on Cloud Run", () => {
    expect(() => env({ ...base, K_SERVICE: "admin", E2E: "1" })).toThrow("Cloud Run");
    expect(() => env({ ...base, K_SERVICE: "admin", GEMINI_FAKE_URL: "http://127.0.0.1:9" })).toThrow("Cloud Run");
  });
  it("is on with a key and a valid model", () => {
    expect(assistantEnabled({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: "gemini-2.5-flash" })).toBe(true);
  });
  it.each(["", "   ", "\t\n"])("treats a blank key %j as unset, even with a bad model absent", (k) => {
    const src = { ...base, GEMINI_API_KEY: k };
    expect(() => env(src)).not.toThrow();
    expect(assistantEnabled(src)).toBe(false);
    expect(assistantEnabled({ ...src, GEMINI_MODEL: "gemini-2.5-flash" })).toBe(false);
  });
  it("a model without a key is off", () => {
    expect(assistantEnabled({ ...base, GEMINI_MODEL: "gemini-2.5-flash" })).toBe(false);
  });
  it.each([undefined, "", "  "])("key set but model %j: startup error naming only GEMINI_MODEL", (m) => {
    let msg = "";
    try {
      env({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: m });
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toBe("Error: Missing or invalid env: GEMINI_MODEL");
    expect(msg).not.toContain(KEY);
  });
  it.each(["Gemini-Pro", "a/b", "a b", "-x", "m?key=1", "../x", "x".repeat(65), "gémini"])("rejects unsafe model %j", (m) => {
    expect(() => env({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: m })).toThrow("Missing or invalid env: GEMINI_MODEL");
  });
  it("assistantEnabled throws on a bad model rather than silently enabling", () => {
    expect(() => assistantEnabled({ ...base, GEMINI_API_KEY: KEY, GEMINI_MODEL: "a/b" })).toThrow(/GEMINI_MODEL/);
  });
});
