// T1.13 edge cases (security core): attacks on env, CSP/nonce, middleware, CSRF, rate limiter, clientIp, log,
// error pages, adminAuth and instrumentation. Companion to tests/security.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Pass-through spy so we can prove the CSRF comparison goes through timingSafeEqual.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, default: actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});
const createClientSpy = vi.fn((...args: unknown[]) => ({ fake: true, args }));
vi.mock("@supabase/supabase-js", () => ({ createClient: (...a: unknown[]) => createClientSpy(...a) }));

import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { buildCsp, clientIp, csrfToken, log, newNonce, RateLimiter, verifyCsrf } from "@/lib/security";
import ErrorPage from "@/app/error";
import GlobalError from "@/app/global-error";
import NotFound from "@/app/not-found";

const ROOT = join(__dirname, "..");
const b64 = (n: number, fill = 7) => Buffer.alloc(n, fill).toString("base64");
const good = {
  SUPABASE_URL: "https://proj.supabase.co",
  SUPABASE_ANON_KEY: "anon",
  CSRF_SECRET: b64(48),
  FIELD_ASSIST_DATA_KEY: b64(32),
  FIELD_ASSIST_HASH_KEY: b64(48),
  SUPABASE_SERVICE_ROLE_KEY: "service-SECRET-value-xyz",
};

const errOf = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a throw");
};

/** Parse a CSP header into directive -> sources. */
const parseCsp = (csp: string) =>
  new Map(
    csp
      .split(";")
      .map((p) => p.trim().split(/\s+/))
      .filter((p) => p[0])
      .map(([k, ...v]) => [k!, v] as const),
  );

// ------------------------------------------------------------------------------------------------ env §2.1
describe("env edge cases (§2.1)", () => {
  it("whitespace-only values (space, tab, newline) count as missing for every required var", () => {
    for (const k of Object.keys(good)) {
      for (const blank of ["", " ", "\t", "\n", " \r\n "]) {
        expect(() => env({ ...good, [k]: blank }), `${k}=${JSON.stringify(blank)}`).toThrow(`Missing or invalid env: ${k}`);
      }
    }
  });

  it("error message names the variable only, never any value (including other valid secrets)", () => {
    const bad = { ...good, SUPABASE_URL: "ftp://user:hunter2@evil.example/x", CSRF_SECRET: "c2hvcnQ=" };
    const e = errOf(() => env(bad));
    expect(e.message).toBe("Missing or invalid env: SUPABASE_URL, CSRF_SECRET");
    const dump = `${e.message}\n${e.stack ?? ""}\n${JSON.stringify(e)}\n${String((e as { cause?: unknown }).cause ?? "")}`;
    for (const v of ["hunter2", "evil.example", "c2hvcnQ=", good.SUPABASE_SERVICE_ROLE_KEY, good.FIELD_ASSIST_DATA_KEY]) {
      expect(dump).not.toContain(v);
    }
  });

  it("data key: exactly 32 bytes — 31 and 33 rejected on both sides of the limit", () => {
    expect(env({ ...good, FIELD_ASSIST_DATA_KEY: b64(32) }).FIELD_ASSIST_DATA_KEY).toBe(b64(32));
    for (const n of [0, 1, 31, 33, 64]) expect(() => env({ ...good, FIELD_ASSIST_DATA_KEY: b64(n) })).toThrow("FIELD_ASSIST_DATA_KEY");
  });

  it("CSRF and hash keys: >= 32 bytes — 32 accepted, 31 rejected", () => {
    for (const k of ["CSRF_SECRET", "FIELD_ASSIST_HASH_KEY"] as const) {
      expect(env({ ...good, [k]: b64(32) })[k]).toBe(b64(32));
      expect(() => env({ ...good, [k]: b64(31) })).toThrow(k);
    }
  });

  it("base64 keys: url-safe alphabet, missing padding, embedded whitespace and junk are rejected", () => {
    const std = Buffer.alloc(32, 0xfb).toString("base64"); // contains + and /
    const url = Buffer.alloc(32, 0xfb).toString("base64url"); // contains - and _, no padding
    expect(env({ ...good, FIELD_ASSIST_DATA_KEY: std }).FIELD_ASSIST_DATA_KEY).toBe(std);
    for (const v of [url, std.replace(/=+$/, ""), `${std.slice(0, 10)} ${std.slice(10)}`, `${std}===`, `${std}#`]) {
      expect(() => env({ ...good, FIELD_ASSIST_DATA_KEY: v }), v).toThrow("FIELD_ASSIST_DATA_KEY");
    }
  });

  it("SUPABASE_URL: only http(s) absolute URLs", () => {
    for (const v of ["proj.supabase.co", "//proj.supabase.co", "ftp://proj.supabase.co", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ws://proj.supabase.co"]) {
      expect(() => env({ ...good, SUPABASE_URL: v }), v).toThrow("SUPABASE_URL");
    }
  });

  it("GEMINI_MODEL: path, query, traversal, encoding and uppercase are rejected; 64-char boundary", () => {
    const bad = ["../etc", "..", ".", "a/b", "models/x", "gemini?x=1", "gemini#x", "gemini%2e%2e", "gemini:generate", "Gemini-2", "gémini", "a b", "-a", ".a", "a".repeat(65), "gemini\u0000"];
    for (const m of bad) expect(() => env({ ...good, GEMINI_MODEL: m }), JSON.stringify(m)).toThrow("GEMINI_MODEL");
    expect(env({ ...good, GEMINI_MODEL: "a".repeat(64) }).GEMINI_MODEL).toBe("a".repeat(64));
    expect(env({ ...good, GEMINI_MODEL: "a" }).GEMINI_MODEL).toBe("a");
    expect(env({ ...good, GEMINI_MODEL: "gemini-2.5-flash\n" }).GEMINI_MODEL).toBe("gemini-2.5-flash");
  });

  it("GEMINI_MODEL error never echoes the bad value", () => {
    expect(errOf(() => env({ ...good, GEMINI_MODEL: "../../SECRETPATH" })).message).not.toContain("SECRETPATH");
  });

  it("lib/env.ts and lib/supabase/admin.ts start with import \"server-only\"", () => {
    for (const f of ["lib/env.ts", "lib/supabase/admin.ts"]) {
      const first = readFileSync(join(ROOT, f), "utf8").split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("//"));
      expect(first, f).toMatch(/^import\s+["']server-only["'];?$/);
    }
  });
});

// ------------------------------------------------------------------------------------------------ adminAuth §2.2
describe("adminAuth (§2.2)", () => {
  beforeEach(() => {
    createClientSpy.mockClear();
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("uses the service key and disables session persistence and auto refresh", async () => {
    const { adminAuth } = await import("@/lib/supabase/admin");
    adminAuth();
    expect(createClientSpy).toHaveBeenCalledTimes(1);
    const [url, key, opts] = createClientSpy.mock.calls[0]!;
    expect(url).toBe(good.SUPABASE_URL);
    expect(key).toBe(good.SUPABASE_SERVICE_ROLE_KEY);
    expect((opts as { auth: Record<string, unknown> }).auth).toMatchObject({ persistSession: false, autoRefreshToken: false });
  });

  it("refuses to build a client when the service key is blank", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "  ");
    const { adminAuth } = await import("@/lib/supabase/admin");
    expect(() => adminAuth()).toThrow("SUPABASE_SERVICE_ROLE_KEY");
    expect(createClientSpy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------ instrumentation
describe("instrumentation register() (§2.1 fail at startup)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("throws naming the variable on the nodejs runtime", async () => {
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(31));
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { register } = await import("@/instrumentation");
    await expect(register()).rejects.toThrow("Missing or invalid env: FIELD_ASSIST_DATA_KEY");
  });

  it("passes with a valid env", async () => {
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ CSP §2.5
describe("buildCsp / newNonce edge cases (§2.5)", () => {
  const origin = "https://proj.supabase.co";

  it("1000 nonces: all unique, base64, exactly 16 bytes (128 bits)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const n = newNonce();
      expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(Buffer.from(n, "base64")).toHaveLength(16);
      seen.add(n);
    }
    expect(seen.size).toBe(1000);
  });

  it("nonce bits look random (not a counter): byte distribution across 1000 nonces covers most values", () => {
    const bytes = new Set<number>();
    for (let i = 0; i < 1000; i++) for (const b of Buffer.from(newNonce(), "base64")) bytes.add(b);
    expect(bytes.size).toBeGreaterThan(240);
  });

  it("production policy: no unsafe-inline / unsafe-eval / wildcard anywhere; locked directives", () => {
    const csp = buildCsp("Tk9OQ0U=", { supabaseOrigin: origin });
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes|\*/);
    const d = parseCsp(csp);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
    expect(d.get("form-action")).toEqual(["'self'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("default-src")).toEqual(["'none'"]);
    expect(d.get("connect-src")).toEqual(["'self'"]); // §2.5: self only
    expect(d.get("script-src")).toEqual(["'self'", "'nonce-Tk9OQ0U='", "'strict-dynamic'"]);
    expect(d.get("img-src")).toEqual(["'self'", "data:", "blob:", "https://tile.openstreetmap.org", origin]);
    expect(d.get("media-src")).toEqual([origin]);
  });

  it("dev adds unsafe-eval to script-src only, never unsafe-inline", () => {
    const d = parseCsp(buildCsp("Tk9OQ0U=", { supabaseOrigin: origin, dev: true }));
    expect(d.get("script-src")).toContain("'unsafe-eval'");
    expect([...d.entries()].filter(([, v]) => v.includes("'unsafe-eval'")).map(([k]) => k)).toEqual(["script-src"]);
    expect([...d.values()].flat()).not.toContain("'unsafe-inline'");
  });

  it("no duplicate directives", () => {
    const names = buildCsp("x", { supabaseOrigin: origin }).split(";").map((p) => p.trim().split(/\s+/)[0]);
    expect(new Set(names).size).toBe(names.length);
  });
});

// ------------------------------------------------------------------------------------------------ middleware §2.3/§2.5
describe("middleware CSP + x-nonce (§2.5, T1.13 AC1 origin only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function load(supabaseUrl: string, nodeEnv = "production") {
    vi.resetModules();
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.stubEnv("SUPABASE_URL", supabaseUrl);
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("PUBLIC_ORIGIN", "https://admin.test"); // the auth middleware reads env()
    const { middleware } = await import("@/middleware");
    const { NextRequest } = await import("next/server");
    return (path = "/login") => middleware(new NextRequest(`https://admin.test${path}`));
  }

  it("1000 requests: fresh nonce per response, never reused, and the x-nonce request header matches the CSP", async () => {
    const run = await load(good.SUPABASE_URL);
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const res = await run();
      const csp = res.headers.get("content-security-policy") ?? "";
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeTruthy();
      expect(Buffer.from(nonce!, "base64")).toHaveLength(16);
      expect(csp.match(/'nonce-([^']+)'/g)!.every((m) => m === `'nonce-${nonce}'`)).toBe(true); // script + style share it
      expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
      expect(seen.has(nonce!)).toBe(false);
      seen.add(nonce!);
    }
  });

  it("the nonce is not exposed as a response header", async () => {
    const run = await load(good.SUPABASE_URL);
    const res = await run();
    expect(res.headers.get("x-nonce")).toBeNull();
  });

  it("production NODE_ENV: no unsafe-eval; development: unsafe-eval", async () => {
    expect((await (await load(good.SUPABASE_URL, "production"))()).headers.get("content-security-policy")).not.toContain("unsafe-eval");
    expect((await (await load(good.SUPABASE_URL, "test"))()).headers.get("content-security-policy")).not.toContain("unsafe-eval");
    expect((await (await load(good.SUPABASE_URL, "development"))()).headers.get("content-security-policy")).toContain("'unsafe-eval'");
  });

  it.each([
    ["path", "https://proj.supabase.co/rest/v1/", "https://proj.supabase.co"],
    ["query", "https://proj.supabase.co?x=1 'unsafe-inline'", "https://proj.supabase.co"],
    ["fragment", "https://proj.supabase.co/#frag", "https://proj.supabase.co"],
    ["userinfo", "https://user:pa55@proj.supabase.co", "https://proj.supabase.co"],
    ["default port", "https://proj.supabase.co:443/", "https://proj.supabase.co"],
    ["upper-case host", "https://PROJ.Supabase.CO", "https://proj.supabase.co"],
    ["custom port", "https://proj.supabase.co:8443/x", "https://proj.supabase.co:8443"],
  ])("SUPABASE_URL with %s is reduced to its origin in img-src/media-src", async (_n, url, expected) => {
    const csp = (await (await load(url))()).headers.get("content-security-policy")!;
    const d = parseCsp(csp);
    expect(d.get("img-src")!.at(-1)).toBe(expected);
    expect(d.get("media-src")).toEqual([expected]);
    for (const leak of ["pa55", "user", "rest/v1", "x=1", "frag", "unsafe-inline"]) expect(csp).not.toContain(leak);
  });

  it("middleware throws (fails closed) on an invalid SUPABASE_URL instead of emitting a broken CSP", async () => {
    const run = await load("not a url");
    await expect(run()).rejects.toThrow("SUPABASE_URL");
  });
});

// ------------------------------------------------------------------------------------------------ CSRF §2.4
describe("verifyCsrf edge cases (§2.4)", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.mocked(timingSafeEqual).mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  const req = (h: Record<string, string>, method = "POST", url = "https://app.test/api/x") => new Request(url, { method, headers: h });
  const ok = (sid = "s1") => ({ origin: "https://app.test", "x-csrf-token": csrfToken(sid) });

  it("baseline valid request passes and the compare uses crypto.timingSafeEqual", () => {
    expect(verifyCsrf(req(ok()), "s1")).toBe(true);
    expect(timingSafeEqual).toHaveBeenCalled();
  });

  it("empty token header, empty sessionId, empty Origin are rejected", () => {
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": "" }), "s1")).toBe(false);
    expect(verifyCsrf(req({ origin: "https://app.test", "x-csrf-token": csrfToken("") }), "")).toBe(false);
    expect(verifyCsrf(req({ ...ok(), origin: "" }), "s1")).toBe(false);
  });

  it("wrong tokens of the right length are rejected via the timing-safe path (one flipped char, other session, other secret)", () => {
    const t = csrfToken("s1");
    const flipped = (t[0] === "A" ? "B" : "A") + t.slice(1);
    vi.mocked(timingSafeEqual).mockClear();
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": flipped }), "s1")).toBe(false);
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": csrfToken("s2") }), "s1")).toBe(false);
    vi.stubEnv("CSRF_SECRET", b64(48, 9));
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": t }), "s1")).toBe(false); // token minted under the old secret
  });

  it("token is bound to the session: near-identical session ids give different tokens", () => {
    const ids = ["s1", "s1 ", "S1", "s10", "s1\u0000", "s"];
    expect(new Set(ids.map(csrfToken)).size).toBe(ids.length);
  });

  it("over-long, multi-byte, padded or whitespace-wrapped tokens are rejected without throwing", () => {
    const t = csrfToken("s1");
    for (const bad of [`${t}=`, `${t}A`, t.slice(0, -1), "é".repeat(43), `${t.slice(0, 41)}é`, "A".repeat(10_000)]) {
      expect(() => verifyCsrf(req({ ...ok(), "x-csrf-token": bad }), "s1"), bad.slice(0, 50)).not.toThrow();
      expect(verifyCsrf(req({ ...ok(), "x-csrf-token": bad }), "s1")).toBe(false);
    }
  });

  it.each([
    ["other site", "https://evil.test"],
    ["http downgrade", "http://app.test"],
    ["subdomain", "https://x.app.test"],
    ["suffix attack", "https://app.test.evil.test"],
    ["explicit port", "https://app.test:8443"],
    ["trailing slash", "https://app.test/"],
    ["null", "null"],
    ["NULL upper", "NULL"],
  ])("Origin %s (%s) → false", (_n, origin) => {
    expect(verifyCsrf(req({ ...ok(), origin }), "s1")).toBe(false);
  });

  it("unsafe methods in any case are checked (post, PUT, PATCH, DELETE, custom)", () => {
    for (const m of ["post", "PUT", "PATCH", "DELETE", "PROPFIND"]) {
      expect(verifyCsrf(req({ origin: "https://app.test" }, m), "s1"), m).toBe(false);
    }
  });

  it("a cross-site Sec-Fetch-Site with a missing Origin is rejected", () => {
    expect(verifyCsrf(req({ "x-csrf-token": csrfToken("s1"), "sec-fetch-site": "cross-site" }), "s1")).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ RateLimiter §2.7
describe("RateLimiter edge cases (§2.7)", () => {
  it("window boundary: a hit exactly windowMs old has left the window, one ms younger has not", () => {
    const a = new RateLimiter(1, 1000);
    a.hit("k", 0);
    expect(a.hit("k", 999).ok).toBe(false);
    const b = new RateLimiter(1, 1000);
    b.hit("k", 0);
    expect(b.hit("k", 1000).ok).toBe(true);
  });

  it("retryAfter counts down to the oldest hit's expiry and is at least 1 s", () => {
    const rl = new RateLimiter(1, 600_000);
    rl.hit("k", 0);
    expect(rl.hit("k", 1).retryAfter).toBe(600);
    expect(rl.hit("k", 599_001).retryAfter).toBe(1);
    expect(rl.hit("k", 599_999).retryAfter).toBe(1);
  });

  it("blocked attempts are not recorded (a blocked flood does not extend the lockout)", () => {
    const rl = new RateLimiter(2, 1000);
    rl.hit("k", 0);
    rl.hit("k", 10);
    for (let t = 20; t < 1000; t += 10) expect(rl.hit("k", t).ok).toBe(false);
    expect(rl.hit("k", 1001).ok).toBe(true);
  });

  it("per-key isolation, including keys that differ only by case or whitespace", () => {
    const rl = new RateLimiter(1, 60_000);
    for (const k of ["user", "User", "user ", "", "user\u0000"]) expect(rl.hit(k, 0).ok, JSON.stringify(k)).toBe(true);
    expect(rl.hit("user", 1).ok).toBe(false);
  });

  it("prototype-like keys are ordinary keys", () => {
    const rl = new RateLimiter(1, 60_000);
    for (const k of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(rl.hit(k, 0).ok).toBe(true);
      expect(rl.hit(k, 1).ok).toBe(false);
    }
  });

  it("memory cap: never more than maxKeys entries; evicts the least recently used, not a recently blocked key", () => {
    const rl = new RateLimiter(1, 60_000, 3);
    rl.hit("a", 0);
    rl.hit("b", 0);
    rl.hit("c", 0);
    expect(rl.hit("a", 1).ok).toBe(false); // touch a -> most recent
    rl.hit("d", 2); // evicts b (LRU)
    const size = (rl as unknown as { hits: Map<string, unknown> }).hits.size;
    expect(size).toBe(3);
    expect(rl.hit("a", 3).ok).toBe(false); // still tracked
    expect(rl.hit("b", 3).ok).toBe(true); // was evicted
  });

  it("default cap is 10 000 keys exactly: 10 000 kept, the 10 001st evicts one", () => {
    const rl = new RateLimiter(1, 60_000);
    for (let i = 0; i < 10_000; i++) rl.hit(`k${i}`, 0);
    const hits = (rl as unknown as { hits: Map<string, unknown> }).hits;
    expect(hits.size).toBe(10_000);
    expect(rl.hit("k0", 1).ok).toBe(false); // still present at exactly the cap (and now MRU)
    rl.hit("k-new", 2);
    expect(hits.size).toBe(10_000);
    expect(rl.hit("k1", 3).ok).toBe(true); // k1 was LRU after k0 was touched
  });

  it("clock going backwards: does not throw, still enforces the limit", () => {
    const rl = new RateLimiter(2, 10_000);
    rl.hit("k", 50_000);
    rl.hit("k", 50_001);
    const r = rl.hit("k", 1_000);
    expect(r.ok).toBe(false);
    expect(Number.isFinite(r.retryAfter)).toBe(true);
    expect(r.retryAfter).toBeGreaterThanOrEqual(1);
  });

  it("clock going backwards: retryAfter never exceeds the window length", () => {
    const rl = new RateLimiter(1, 10_000);
    rl.hit("k", 1_000_000); // recorded with a clock 1000 s ahead
    const r = rl.hit("k", 0); // NTP step back
    expect(r.ok).toBe(false);
    expect(r.retryAfter).toBeLessThanOrEqual(10);
  });

  it("clock going backwards: a key is not locked out for longer than the window once time is sane again", () => {
    const rl = new RateLimiter(1, 10_000);
    rl.hit("k", 1_000_000);
    expect(rl.hit("k", 20_001).ok).toBe(true); // > window after the step-back point
  });
});

// ------------------------------------------------------------------------------------------------ clientIp §2.7 N-14
describe("clientIp edge cases (§2.7, N-14: right-most XFF, Cloud Run appends the real peer)", () => {
  const ip = (v: string) => clientIp(new Headers({ "x-forwarded-for": v }));

  it("a client-spoofed left part cannot change the key", () => {
    expect(ip("6.6.6.6, 203.0.113.9")).toBe("203.0.113.9");
    expect(ip("203.0.113.9, 6.6.6.6, 1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
  });

  it("IPv6 and bracketed/ported forms are returned verbatim (still one stable key per peer)", () => {
    expect(ip("1.1.1.1, 2001:db8::1")).toBe("2001:db8::1");
    expect(ip("[2001:db8::1]:443")).toBe("[2001:db8::1]:443");
  });

  it("tabs and odd whitespace around entries are trimmed", () => {
    expect(ip("1.1.1.1,\t2.2.2.2\t")).toBe("2.2.2.2");
  });

  it("only-commas or whitespace-only header is unknown", () => {
    expect(ip(",,,")).toBe("unknown");
    expect(ip("\t")).toBe("unknown");
  });

  it("ignores X-Real-IP / Forwarded / CF headers (only XFF is trusted)", () => {
    const h = new Headers({ "x-real-ip": "6.6.6.6", forwarded: "for=6.6.6.6", "cf-connecting-ip": "6.6.6.6" });
    expect(clientIp(h)).toBe("unknown");
  });

  it("a very long spoofed header is handled and still returns the right-most entry", () => {
    expect(ip(`${"9.9.9.9,".repeat(5000)}203.0.113.9`)).toBe("203.0.113.9");
  });
});

// ------------------------------------------------------------------------------------------------ log §2.6
describe("log edge cases (§2.6)", () => {
  const capture = (fn: () => void) => {
    const w = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      fn();
      return w.mock.calls.map((c) => String(c[0]));
    } finally {
      w.mockRestore();
    }
  };

  it("drops cookie, authorization, headers, email, input, sessionId, apikey and nested objects", () => {
    const [out] = capture(() =>
      log("warn", "m", {
        cookie: "__Host-fa-auth=abc",
        authorization: "Bearer eyJhbGciOi",
        Authorization: "Bearer eyJhbGciOi",
        headers: { cookie: "x" },
        email: "a@b.co",
        input: { phone: "9876543210" },
        sessionId: "sess-1",
        apikey: "service",
        Route: "/caps",
        ROUTE: "/caps",
      }),
    );
    expect(JSON.parse(out!)).toEqual({ severity: "warn", msg: "m" });
  });

  it("writes exactly one newline-terminated JSON line, even when msg contains newlines (no log injection)", () => {
    const out = capture(() => log("info", 'a\n{"severity":"error","msg":"forged"}', { route: "/x\n/y" }));
    expect(out).toHaveLength(1);
    expect(out[0]!.endsWith("\n")).toBe(true);
    expect(out[0]!.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(out[0]!).severity).toBe("info");
  });

  it("a field cannot override severity or msg", () => {
    const [out] = capture(() => log("info", "real", { severity: "error", msg: "fake" } as Record<string, unknown>));
    expect(JSON.parse(out!)).toEqual({ severity: "info", msg: "real" });
  });

  it("allow-listed fields carrying tokens, Authorization, cookies, phones or emails are redacted", () => {
    const [out] = capture(() =>
      log("error", "fail", {
        route: "/employees?phone=9876543210&email=alice@example.com",
        code: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
        action: "__Host-fa-auth=base64-eyJhY2Nlc3M",
      }),
    );
    for (const s of ["9876543210", "alice@example.com", "eyJhbGciOiJIUzI1NiJ9", "eyJhY2Nlc3M"]) expect(out, s).not.toContain(s);
  });

  it("msg carrying a phone number or email is redacted", () => {
    const [out] = capture(() => log("error", "lookup failed for +91 98765 43210 / bob@example.com", {}));
    expect(out).not.toMatch(/98765\s?43210/);
    expect(out).not.toContain("bob@example.com");
  });
});

// ------------------------------------------------------------------------------------------------ error pages §2.6
describe("error pages (§2.6, T1.12 AC8)", () => {
  const boom = () => {
    const e = new Error("db password=hunter2 at row 5");
    e.stack = "Error: db password=hunter2\n    at secretFn (/srv/app/lib/secret.ts:10:5)";
    return Object.assign(e, { digest: "DIGEST-1" });
  };

  it("app/error.tsx: digest shown; message, stack, file paths and name absent", () => {
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: boom(), reset: () => {} }));
    expect(html).toContain("DIGEST-1");
    for (const s of ["hunter2", "secretFn", "/srv/app", "secret.ts", "Error:"]) expect(html).not.toContain(s);
  });

  it("app/error.tsx without a digest shows no 'Reference' and no 'undefined'", () => {
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: new Error("x-secret"), reset: () => {} }));
    expect(html).not.toMatch(/Reference|undefined|null|x-secret/);
  });

  it("app/error.tsx escapes a hostile digest (no HTML injection)", () => {
    const e = Object.assign(new Error("m"), { digest: "<img src=x onerror=alert(1)>" });
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: e, reset: () => {} }));
    expect(html).not.toContain("<img");
  });

  it("app/global-error.tsx: own <html lang>, digest only, no message/stack", () => {
    const html = renderToStaticMarkup(createElement(GlobalError, { error: boom(), reset: () => {} }));
    expect(html).toMatch(/^<html lang="en">/);
    expect(html).toContain("DIGEST-1");
    for (const s of ["hunter2", "secretFn", "/srv/app"]) expect(html).not.toContain(s);
    expect(html).not.toMatch(/<script|<style|style=/);
  });

  it("app/not-found.tsx: generic text, no inline script/style", () => {
    const html = renderToStaticMarkup(createElement(NotFound));
    expect(html).toContain("Page not found");
    expect(html).not.toMatch(/<script|<style|style=/);
  });

  it("each error page source is at most 20 lines and has no style prop or dangerouslySetInnerHTML", () => {
    for (const f of ["app/error.tsx", "app/global-error.tsx", "app/not-found.tsx"]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src.trimEnd().split(/\r?\n/).length, f).toBeLessThanOrEqual(20);
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML|style=\{|error\.(message|stack)/);
    }
  });
});
