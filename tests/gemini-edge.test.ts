// T3.7c edge cases: request shape, response parsing, timeouts and key leakage.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callsReply, fakeGemini, textReply, type FakeReply } from "./fake-gemini.ts";

vi.mock("server-only", () => ({}));
const { GeminiUnavailable, TEXT_CAP, functionResponse, generate } = await import("@/lib/gemini");

const KEY = "AIzaSy-edge-secret-canary-9z9z";
const k32 = Buffer.alloc(32, 7).toString("base64");
const ENV = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "a",
  SUPABASE_SERVICE_ROLE_KEY: "s",
  CSRF_SECRET: k32,
  FIELD_ASSIST_DATA_KEY: k32,
  FIELD_ASSIST_HASH_KEY: k32,
  GEMINI_API_KEY: KEY,
  GEMINI_MODEL: "gemini-2.5-flash",
};
const saved = { ...process.env };
let logged: string[] = [];
const fmt = (x: unknown) => (x instanceof Error ? `${x.stack} ${String(x.cause)}` : typeof x === "string" ? x : JSON.stringify(x));
beforeEach(() => {
  Object.assign(process.env, ENV);
  logged = [];
  for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(fmt).join(" ")));
  }
});
afterEach(() => {
  process.env = { ...saved };
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(logged.join("\n")).not.toContain(KEY);
});

const base = { system: "sys", contents: [{ role: "user" as const, parts: [{ text: "hi" }] }], functions: [{ name: "f", description: "d" }] };
const run = (r: FakeReply | FakeReply[], extra: Partial<Parameters<typeof generate>[0]> = {}) => {
  const f = fakeGemini(Array.isArray(r) ? r : [r]);
  return { f, p: generate({ ...base, fetchImpl: f.fetchImpl, ...extra }) };
};
type GU = InstanceType<typeof GeminiUnavailable>;
const fail = async (p: Promise<unknown>): Promise<GU> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GeminiUnavailable);
    const g = e as GU;
    for (const s of [g.message, String(g), g.stack ?? "", String(g.cause ?? ""), JSON.stringify(g), JSON.stringify(Object.getOwnPropertyDescriptors(g))]) {
      expect(s).not.toContain(KEY);
    }
    return g;
  }
  throw new Error("did not throw");
};
const reason = async (p: Promise<unknown>) => (await fail(p)).reason;
const cand = (c: unknown, extra: Record<string, unknown> = {}): FakeReply => ({ json: { candidates: [c], ...extra } });

describe("assistant off", () => {
  it("no key → GeminiUnavailable('error') and no fetch", async () => {
    delete process.env.GEMINI_API_KEY;
    const { f, p } = run(textReply("x"));
    expect(await reason(p)).toBe("error");
    expect(f.calls).toHaveLength(0);
  });
  it("whitespace key → off, no fetch", async () => {
    process.env.GEMINI_API_KEY = " \t\n";
    const { f, p } = run(textReply("x"));
    expect(await reason(p)).toBe("error");
    expect(f.calls).toHaveLength(0);
  });
});

describe("request URL and key placement (AC1)", () => {
  it.each(["gemini-2.5-flash:generateContent?key=X", "a/../b", "A", "gemini?key=k"])("odd model %j never reaches fetch and never leaks the key", async (m) => {
    process.env.GEMINI_MODEL = m;
    const { f, p } = run(textReply("x"));
    let err: unknown;
    await p.catch((e) => (err = e));
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(KEY);
    expect(f.calls).toHaveLength(0);
  });
  it("URL is exactly the model endpoint, has no query string, and no key", async () => {
    const { f, p } = run(textReply("ok"));
    await p;
    const u = new URL(f.calls[0]!.url);
    expect(u.origin).toBe("https://generativelanguage.googleapis.com");
    expect(u.pathname).toBe("/v1beta/models/gemini-2.5-flash:generateContent");
    expect(u.search).toBe("");
    expect(f.calls[0]!.url).not.toContain(KEY);
    expect(f.calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(f.calls[0]!.headers["content-type"]).toBe("application/json");
  });
  it("a trimmed key is what goes in the header", async () => {
    process.env.GEMINI_API_KEY = `  ${KEY}\n`;
    const { f, p } = run(textReply("ok"));
    await p;
    expect(f.calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
  });
  it("a key with an internal CRLF never reaches fetch as a header value", async () => {
    process.env.GEMINI_API_KEY = `${KEY}\r\nX-Evil: 1`;
    const { f, p } = run(textReply("ok"));
    let err: unknown;
    await p.catch((e) => (err = e));
    expect(String(err ?? "")).not.toContain(KEY);
    expect(f.calls.map((c) => c.headers["x-goog-api-key"])).not.toContain(`${KEY}\r\nX-Evil: 1`);
  });
  it("uses POST and passes an AbortSignal", async () => {
    const spy = vi.fn(fakeGemini([textReply("ok")]).fetchImpl);
    await generate({ ...base, fetchImpl: spy as unknown as typeof fetch });
    const init = spy.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("request body shape", () => {
  it("exact body with tools, role mapping and a functionResponse turn", async () => {
    const contents = [
      { role: "user" as const, parts: [{ text: "sales?" }] },
      { role: "model" as const, parts: [{ functionCall: { name: "f", args: { a: 1 } } }] },
      functionResponse("f", { total: 5 }),
    ];
    const fns = [{ name: "f", description: "d", parameters: { type: "object", properties: {} } }];
    const { f, p } = run(textReply("ok"), { contents, functions: fns });
    await p;
    expect(f.calls[0]!.body).toEqual({
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "sales?" }] },
        { role: "model", parts: [{ functionCall: { name: "f", args: { a: 1 } } }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response: { result: { total: 5 } } } }] },
      ],
      generationConfig: { temperature: 0 },
      tools: [{ functionDeclarations: fns }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    });
    expect(JSON.stringify(f.calls[0]!.body)).not.toContain(KEY);
  });
  it("empty functions → no tools and no toolConfig", async () => {
    const { f, p } = run(textReply("ok"), { functions: [] });
    await p;
    expect(f.calls[0]!.body).not.toHaveProperty("tools");
    expect(f.calls[0]!.body).not.toHaveProperty("toolConfig");
    expect(f.calls[0]!.body.generationConfig).toEqual({ temperature: 0 });
  });
  it.each([null, "s", 0, [1, 2]])("functionResponse wraps result %j under response.result", (r) => {
    expect(functionResponse("n", r)).toEqual({ role: "user", parts: [{ functionResponse: { name: "n", response: { result: r } } }] });
  });
  it("empty system string still sends systemInstruction", async () => {
    const { f, p } = run(textReply("ok"), { system: "" });
    await p;
    expect(f.calls[0]!.body.systemInstruction).toEqual({ parts: [{ text: "" }] });
  });
});

describe("HTTP status mapping (AC2)", () => {
  it.each([
    [{ status: 429 }, "rate_limited"],
    [{ status: 429, text: "" }, "rate_limited"],
    [{ status: 429, text: "<html>Too many</html>" }, "rate_limited"],
    [{ status: 429, json: { error: { code: 429, status: "RESOURCE_EXHAUSTED" } } }, "rate_limited"],
    [{ status: 400 }, "error"],
    [{ status: 401 }, "error"],
    [{ status: 403 }, "error"],
    [{ status: 404 }, "error"],
    [{ status: 500 }, "error"],
    [{ status: 503, text: "<html>busy</html>" }, "error"],
    [{ status: 428 }, "error"],
    [{ status: 430 }, "error"],
  ] as [FakeReply, string][])("%j → %s", async (r, want) => {
    expect(await reason(run(r).p)).toBe(want);
  });
});

describe("malformed 200 bodies (AC2)", () => {
  it.each([
    ["empty body", { text: "" }],
    ["html", { text: "<!doctype html><p>oops</p>" }],
    ["truncated json", { text: '{"candidates":[{"content":{"parts":[{"text":"hi"' }],
    ["json null", { text: "null" }],
    ["json array", { text: "[]" }],
    ["json string", { text: '"hi"' }],
    ["json number", { text: "42" }],
    ["no candidates key", { json: {} }],
    ["candidates []", { json: { candidates: [] } }],
    ["candidates not array", { json: { candidates: { content: {} } } }],
    ["candidate null", { json: { candidates: [null] } }],
    ["candidate string", { json: { candidates: ["x"] } }],
  ] as [string, FakeReply][])("%s → error", async (_n, r) => {
    expect(await reason(run(r).p)).toBe("error");
  });
});

describe("safety and finish reasons", () => {
  it.each(["SAFETY", "OTHER", "BLOCKLIST", "PROHIBITED_CONTENT"])("promptFeedback.blockReason %s → blocked", async (b) => {
    expect(await reason(run({ json: { promptFeedback: { blockReason: b } } }).p)).toBe("blocked");
  });
  it("blockReason wins even when candidates carry text", async () => {
    expect(await reason(run(cand({ content: { parts: [{ text: "x" }] } }, { promptFeedback: { blockReason: "SAFETY" } })).p)).toBe("blocked");
  });
  it("finishReason SAFETY with partial text → blocked (partial text not returned)", async () => {
    expect(await reason(run(cand({ content: { parts: [{ text: "partial" }] }, finishReason: "SAFETY" })).p)).toBe("blocked");
  });
  it("finishReason SAFETY with no content → blocked", async () => {
    expect(await reason(run(cand({ finishReason: "SAFETY" })).p)).toBe("blocked");
  });
  it("promptFeedback without blockReason does not block", async () => {
    expect(await run(cand({ content: { parts: [{ text: "ok" }] } }, { promptFeedback: { safetyRatings: [] } })).p).toEqual({ text: "ok", calls: [] });
  });
  // The spec names only SAFETY. These pin current behaviour for the others.
  it.each(["RECITATION", "OTHER", "MAX_TOKENS", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"])("finishReason %s with text returns the text (not blocked)", async (fr) => {
    expect(await run(cand({ content: { parts: [{ text: "t" }] }, finishReason: fr })).p).toEqual({ text: "t", calls: [] });
  });
  it.each(["RECITATION", "OTHER"])("finishReason %s with no content resolves to an empty turn (pinned; not mapped to error)", async (fr) => {
    expect(await run(cand({ finishReason: fr })).p).toEqual({ text: null, calls: [] });
  });
});

describe("parts parsing (AC3)", () => {
  it("candidate without content → empty turn", async () => {
    expect(await run(cand({ finishReason: "STOP" })).p).toEqual({ text: null, calls: [] });
  });
  it("parts with neither text nor calls → empty turn", async () => {
    expect(await run(cand({ content: { parts: [{}, { inlineData: {} }, null, "x", 3] } })).p).toEqual({ text: null, calls: [] });
  });
  it("empty-string text → null", async () => {
    expect(await run(textReply("")).p).toEqual({ text: null, calls: [] });
  });
  it("multiple calls interleaved with text: calls in order, text concatenated", async () => {
    const r = cand({
      content: {
        parts: [{ text: "a" }, { functionCall: { name: "one", args: { i: 1 } } }, { text: "b" }, { functionCall: { name: "two", args: { i: 2 } } }, { functionCall: { name: "three", args: {} } }],
      },
    });
    expect(await run(r).p).toEqual({ text: "ab", calls: [{ name: "one", args: { i: 1 } }, { name: "two", args: { i: 2 } }, { name: "three", args: {} }] });
  });
  it("duplicate calls with the same name are both kept in order", async () => {
    expect((await run(callsReply({ name: "f", args: { n: 1 } }, { name: "f", args: { n: 2 } })).p).calls).toEqual([
      { name: "f", args: { n: 1 } },
      { name: "f", args: { n: 2 } },
    ]);
  });
  it.each([null, undefined, [1, 2], [], "str", 7, true])("non-object args %j → {}", async (a) => {
    expect((await run(callsReply({ name: "f", args: a })).p).calls).toEqual([{ name: "f", args: {} }]);
  });
  it("nested object args pass through", async () => {
    expect((await run(callsReply({ name: "f", args: { q: { from: "2026-01-01" }, l: [1] } })).p).calls[0]!.args).toEqual({ q: { from: "2026-01-01" }, l: [1] });
  });
  it.each([undefined, 5, null])("call with non-string name %j is dropped", async (n) => {
    expect((await run(cand({ content: { parts: [{ functionCall: { name: n, args: {} } }] } })).p).calls).toEqual([]);
  });
});

describe("text cap (AC3)", () => {
  it("exactly 4000 chars is kept whole", async () => {
    expect((await run(textReply("x".repeat(4000))).p).text).toHaveLength(4000);
    expect(TEXT_CAP).toBe(4000);
  });
  it("4001 chars is cut to 4000", async () => {
    expect((await run(textReply("x".repeat(4001))).p).text).toBe("x".repeat(4000));
  });
  it("cap applies to the concatenation of several text parts", async () => {
    const t = (await run(cand({ content: { parts: [{ text: "a".repeat(3000) }, { text: "b".repeat(3000) }] } })).p).text!;
    expect(t).toHaveLength(4000);
    expect(t.endsWith("b".repeat(1000))).toBe(true);
  });
  it("multi-byte BMP text at the cap is unchanged", async () => {
    const s = "₹".repeat(4000);
    expect((await run(textReply(s)).p).text).toBe(s);
  });
  it("an emoji straddling the cap does not leave a lone surrogate", async () => {
    const t = (await run(textReply("a".repeat(3999) + "😀" + "z")).p).text!;
    expect(t.length).toBeLessThanOrEqual(4000);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t)).toBe(false);
  });
});

describe("timeout and network failures (AC2)", () => {
  it("default is exactly 20 s: pending at 19 999 ms, timeout at 20 000 ms", async () => {
    vi.useFakeTimers();
    const { p } = run({ hang: true });
    let settled = false;
    const out = fail(p).then((g) => ((settled = true), g.reason));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await out).toBe("timeout");
  });
  it("custom timeoutMs is honoured", async () => {
    vi.useFakeTimers();
    const { p } = run({ hang: true }, { timeoutMs: 500 });
    let settled = false;
    const out = fail(p).then((g) => ((settled = true), g.reason));
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await out).toBe("timeout");
  });
  it("timer is cleared after success", async () => {
    vi.useFakeTimers();
    await run(textReply("ok")).p;
    expect(vi.getTimerCount()).toBe(0);
  });
  it("timer is cleared after an HTTP error", async () => {
    vi.useFakeTimers();
    await fail(run({ status: 500 }).p);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("abort while reading the body → timeout", async () => {
    const fetchImpl = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"candidates":['));
          init?.signal?.addEventListener("abort", () => c.error(Object.assign(new Error("aborted"), { name: "AbortError" })));
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    expect(await reason(generate({ ...base, fetchImpl, timeoutMs: 30 }))).toBe("timeout");
  });
  it("fetch rejecting with a TypeError (network) → error, original dropped", async () => {
    const g = await fail(run({ throws: new TypeError(`fetch failed for key=${KEY}`) }).p);
    expect(g.reason).toBe("error");
    expect(g.cause).toBeUndefined();
  });
  it("fetch rejecting with an AbortError before the timer fired → error, not timeout", async () => {
    expect(await reason(run({ throws: Object.assign(new Error("x"), { name: "AbortError" }) }).p)).toBe("error");
  });
  it("fetch throwing synchronously → error", async () => {
    const fetchImpl = (() => {
      throw new TypeError(`bad header ${KEY}`);
    }) as unknown as typeof fetch;
    expect(await reason(generate({ ...base, fetchImpl }))).toBe("error");
  });
});

describe("key leakage on every path (AC1)", () => {
  it.each([400, 401, 403, 429, 500, 503])("status %i with a body that echoes the request (incl. key) leaks nothing", async (s) => {
    await fail(run({ status: s, echoRequest: true }).p);
  });
  it("200 body echoing the key in a malformed shape leaks nothing", async () => {
    await fail(run({ text: `{"error":"${KEY}"` }).p);
  });
  it("blocked response echoing the key leaks nothing", async () => {
    await fail(run({ json: { promptFeedback: { blockReason: `SAFETY ${KEY}` } } }).p);
  });
  it("error carries only name and reason as own enumerable props", async () => {
    const g = await fail(run({ status: 500, echoRequest: true }).p);
    expect(Object.keys(g).sort()).toEqual(["name", "reason"]);
    expect(g.message).toBe("Gemini unavailable: error");
  });
});
