import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { env } from "@/lib/env";
import { buildCsp, clientIp, csrfToken, log, newNonce, RateLimiter, verifyCsrf } from "@/lib/security";
import ErrorPage from "@/app/error";

const b64 = (n: number) => Buffer.alloc(n, 7).toString("base64");
const good = {
  SUPABASE_URL: "http://127.0.0.1:54339",
  SUPABASE_ANON_KEY: "anon",
  CSRF_SECRET: b64(48),
  FIELD_ASSIST_DATA_KEY: b64(32),
  FIELD_ASSIST_HASH_KEY: b64(48),
  SUPABASE_SERVICE_ROLE_KEY: "service",
};

describe("env", () => {
  it("accepts a valid environment", () => expect(env(good).SUPABASE_URL).toBe(good.SUPABASE_URL));
  it("names the variable, never the value", () => {
    const bad = { ...good, FIELD_ASSIST_DATA_KEY: b64(31) };
    expect(() => env(bad)).toThrow("Missing or invalid env: FIELD_ASSIST_DATA_KEY");
    try {
      env(bad);
    } catch (e) {
      expect(String(e)).not.toContain(bad.FIELD_ASSIST_DATA_KEY);
    }
  });
  it("rejects a 33-byte data key and short secrets", () => {
    expect(() => env({ ...good, FIELD_ASSIST_DATA_KEY: b64(33) })).toThrow("FIELD_ASSIST_DATA_KEY");
    expect(() => env({ ...good, CSRF_SECRET: b64(31) })).toThrow("CSRF_SECRET");
    expect(() => env({ ...good, FIELD_ASSIST_HASH_KEY: b64(31) })).toThrow("FIELD_ASSIST_HASH_KEY");
  });
  it("treats empty and whitespace as missing", () => {
    expect(() => env({ ...good, SUPABASE_ANON_KEY: "   " })).toThrow("Missing or invalid env: SUPABASE_ANON_KEY");
    expect(() => env({ ...good, SUPABASE_URL: "" })).toThrow("SUPABASE_URL");
  });
  it("tolerates surrounding whitespace on a valid value and rejects non-base64", () => {
    expect(env({ ...good, FIELD_ASSIST_DATA_KEY: ` ${b64(32)}\n` }).FIELD_ASSIST_DATA_KEY).toBe(b64(32));
    expect(() => env({ ...good, CSRF_SECRET: "!".repeat(64) })).toThrow("CSRF_SECRET");
  });
  it("lists every bad variable", () => {
    expect(() => env({})).toThrow(/SUPABASE_URL.*SUPABASE_ANON_KEY.*CSRF_SECRET.*FIELD_ASSIST_DATA_KEY.*FIELD_ASSIST_HASH_KEY.*SUPABASE_SERVICE_ROLE_KEY/);
  });
  it("requires the service-role key, empty counts as missing, never printing it", () => {
    expect(() => env({ ...good, SUPABASE_SERVICE_ROLE_KEY: "" })).toThrow("Missing or invalid env: SUPABASE_SERVICE_ROLE_KEY");
    expect(() => env({ ...good, SUPABASE_SERVICE_ROLE_KEY: undefined })).toThrow("SUPABASE_SERVICE_ROLE_KEY");
  });
  it("Gemini variables are optional, empty is unset, and the model is pattern-checked", () => {
    expect(env(good).GEMINI_API_KEY).toBeUndefined();
    expect(env({ ...good, GEMINI_API_KEY: "", GEMINI_MODEL: " " }).GEMINI_MODEL).toBeUndefined();
    expect(env({ ...good, GEMINI_MODEL: "gemini-2.5-flash" }).GEMINI_MODEL).toBe("gemini-2.5-flash");
    for (const m of ["Gemini", "-x", "a b", "a".repeat(65), "x/../y"]) expect(() => env({ ...good, GEMINI_MODEL: m })).toThrow("GEMINI_MODEL");
  });
});

describe("buildCsp", () => {
  const n = "AAAAAAAAAAAAAAAAAAAAAA==";
  const supabaseOrigin = "http://127.0.0.1:54339";
  it("is exactly the §2.5 admin policy", () => {
    expect(buildCsp(n, { supabaseOrigin })).toBe(
      `default-src 'none'; script-src 'self' 'nonce-${n}' 'strict-dynamic'; style-src 'self' 'nonce-${n}'; img-src 'self' data: blob: https://tile.openstreetmap.org ${supabaseOrigin}; media-src ${supabaseOrigin}; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests`,
    );
  });
  it("adds unsafe-eval only in development", () => {
    expect(buildCsp(n, { supabaseOrigin })).not.toContain("unsafe-eval");
    expect(buildCsp(n, { supabaseOrigin, dev: true })).toContain(`script-src 'self' 'nonce-${n}' 'strict-dynamic' 'unsafe-eval'`);
  });
  it("nonce is 128-bit base64 and fresh", () => {
    const a = newNonce();
    expect(Buffer.from(a, "base64")).toHaveLength(16);
    expect(newNonce()).not.toBe(a);
  });
});

describe("csrf", () => {
  beforeEach(() => {
    Object.assign(process.env, good);
  });
  const req = (init: { method?: string; origin?: string | null; token?: string }) => {
    const h = new Headers();
    if (init.origin !== null) h.set("origin", init.origin ?? "https://app.test");
    if (init.token) h.set("x-csrf-token", init.token);
    return new Request("https://app.test/api/x", { method: init.method ?? "POST", headers: h });
  };
  it("accepts a valid token and origin", () => {
    expect(verifyCsrf(req({ token: csrfToken("s1") }), "s1")).toBe(true);
  });
  it("rejects missing token, other session, wrong or null origin, missing origin", () => {
    expect(verifyCsrf(req({}), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s2") }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s1"), origin: "https://evil.test" }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s1"), origin: "null" }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s1"), origin: null }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: "short" }), "s1")).toBe(false);
  });
  it("skips HEAD and OPTIONS (and GET)", () => {
    for (const method of ["HEAD", "OPTIONS", "GET"]) expect(verifyCsrf(req({ method, origin: null }), "s1")).toBe(true);
  });
  it("token is base64url and deterministic", () => {
    expect(csrfToken("s1")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(csrfToken("s1")).toBe(csrfToken("s1"));
  });
});

describe("RateLimiter", () => {
  it("blocks past the limit and reports retryAfter in seconds", () => {
    const rl = new RateLimiter(2, 10_000);
    expect(rl.hit("a", 0).ok).toBe(true);
    expect(rl.hit("a", 1000).ok).toBe(true);
    expect(rl.hit("a", 2000)).toEqual({ ok: false, retryAfter: 8 });
    expect(rl.hit("b", 2000).ok).toBe(true);
  });
  it("slides: allows again once the oldest hit leaves the window", () => {
    const rl = new RateLimiter(1, 1000);
    expect(rl.hit("a", 0).ok).toBe(true);
    expect(rl.hit("a", 999).ok).toBe(false);
    expect(rl.hit("a", 1001).ok).toBe(true);
  });
  it("evicts above 10k keys", () => {
    const rl = new RateLimiter(1, 60_000);
    for (let i = 0; i < 10_001; i++) rl.hit(`k${i}`, 0);
    expect(rl.hit("k0", 1).ok).toBe(true); // evicted, so fresh
    expect(rl.hit("k10000", 1).ok).toBe(false); // newest kept
  });
  it("is consistent under concurrent calls", async () => {
    const rl = new RateLimiter(5, 60_000);
    const r = await Promise.all(Array.from({ length: 50 }, async () => rl.hit("x", 0)));
    expect(r.filter((x) => x.ok)).toHaveLength(5);
  });
});

describe("clientIp", () => {
  const ip = (v?: string) => clientIp(new Headers(v === undefined ? {} : { "x-forwarded-for": v }));
  it("returns the right-most entry", () => expect(ip("1.1.1.1, 2.2.2.2,3.3.3.3")).toBe("3.3.3.3"));
  it("ignores spaces and empty entries", () => {
    expect(ip(" 1.1.1.1 ,  , ")).toBe("1.1.1.1");
    expect(ip("1.1.1.1,,")).toBe("1.1.1.1");
  });
  it("is unknown when absent or blank", () => {
    expect(ip()).toBe("unknown");
    expect(ip(" , ")).toBe("unknown");
  });
});

describe("log", () => {
  it("drops non-allow-listed keys", () => {
    const w = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    log("info", "hello", { route: "/x", status: 200, phone: "9999999999", token: "t0k", password: "pw" });
    const out = String(w.mock.calls[0]![0]);
    w.mockRestore();
    expect(JSON.parse(out)).toEqual({ severity: "info", msg: "hello", route: "/x", status: 200 });
    for (const s of ["9999999999", "t0k", "pw"]) expect(out).not.toContain(s);
  });
});

describe("error page", () => {
  it("shows the digest only, no stack or message", () => {
    const e = Object.assign(new Error("secret internals"), { digest: "abc123" });
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: e, reset: () => {} }));
    expect(html).toContain("abc123");
    expect(html).not.toContain("secret internals");
    expect(html).not.toMatch(/\bat \w+.*\(/);
  });
});
