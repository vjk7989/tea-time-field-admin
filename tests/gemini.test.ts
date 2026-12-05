// T3.7c: Gemini REST client against an injected fetch fake. No network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callsReply, fakeGemini, textReply, type FakeReply } from "./fake-gemini.ts";

vi.mock("server-only", () => ({}));
const { GeminiUnavailable, TEXT_CAP, functionResponse, generate } = await import("@/lib/gemini");

const KEY = "AIzaSy-super-secret-canary-0001";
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
beforeEach(() => void Object.assign(process.env, ENV));
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

const base = { system: "sys", contents: [{ role: "user" as const, parts: [{ text: "hi" }] }], functions: [{ name: "f", description: "d" }] };
const run = (r: FakeReply | FakeReply[], extra: { timeoutMs?: number } = {}) => {
  const f = fakeGemini(Array.isArray(r) ? r : [r]);
  return { f, p: generate({ ...base, fetchImpl: f.fetchImpl, ...extra }) };
};
const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GeminiUnavailable);
    return { reason: (e as InstanceType<typeof GeminiUnavailable>).reason, str: String(e), msg: (e as Error).message, e };
  }
  throw new Error("did not throw");
};

describe("request", () => {
  it("posts to the model URL with the key only in x-goog-api-key, temperature 0, AUTO", async () => {
    const { f, p } = run(textReply("ok"));
    expect(await p).toEqual({ text: "ok", calls: [] });
    const c = f.calls[0]!;
    expect(c.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(c.url).not.toContain(KEY);
    expect(c.headers["x-goog-api-key"]).toBe(KEY);
    expect(JSON.stringify(c.body)).not.toContain(KEY);
    expect((c.body.generationConfig as { temperature: number }).temperature).toBe(0);
    expect(c.body.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    expect(c.body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
  });
  it("functionResponse builds the user turn", () => {
    expect(functionResponse("f", { a: 1 })).toEqual({ role: "user", parts: [{ functionResponse: { name: "f", response: { result: { a: 1 } } } }] });
  });
});

describe("error mapping", () => {
  it("429 is rate_limited", async () => expect((await reasonOf(run({ status: 429 }).p)).reason).toBe("rate_limited"));
  it.each([400, 401, 403, 500, 503])("%i is error", async (status) => expect((await reasonOf(run({ status }).p)).reason).toBe("error"));
  it("malformed JSON is error", async () => expect((await reasonOf(run({ text: "{nope" }).p)).reason).toBe("error"));
  it.each([{}, { candidates: [] }, [], null, { candidates: [null] }])("no candidates %j is error", async (json) =>
    expect((await reasonOf(run({ json }).p)).reason).toBe("error"),
  );
  it("blockReason is blocked", async () => expect((await reasonOf(run({ json: { promptFeedback: { blockReason: "SAFETY" } } }).p)).reason).toBe("blocked"));
  it("finishReason SAFETY is blocked", async () =>
    expect((await reasonOf(run({ json: { candidates: [{ finishReason: "SAFETY" }] } }).p)).reason).toBe("blocked"));
  it("a network failure is error", async () => expect((await reasonOf(run({ throws: new Error("ECONNRESET") }).p)).reason).toBe("error"));
  it("a hung request aborts as timeout", async () => expect((await reasonOf(run({ hang: true }, { timeoutMs: 30 }).p)).reason).toBe("timeout"));
  it("the default timeout is 20 s", async () => {
    vi.useFakeTimers();
    try {
      const { p } = run({ hang: true });
      const out = reasonOf(p);
      let settled = false;
      void p.catch(() => (settled = true));
      await vi.advanceTimersByTimeAsync(19_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect((await out).reason).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });
  it("is unavailable (error) when the assistant env is off", async () => {
    delete process.env.GEMINI_API_KEY;
    expect((await reasonOf(run(textReply("x")).p)).reason).toBe("error");
  });
});

describe("key never leaks", () => {
  it.each<[string, FakeReply]>([
    ["429 echoing the request", { status: 429, echoRequest: true }],
    ["500 echoing the request", { status: 500, echoRequest: true }],
    ["200 echoing the key in a broken body", { text: `{bad ${KEY}` }],
    ["network error carrying the key", { throws: new Error(`failed https://x?key=${KEY}`) }],
    ["blocked with the key in the body", { json: { promptFeedback: { blockReason: "OTHER", message: KEY } } }],
  ])("%s: not in String(err), message, stack, cause or logs", async (_n, r) => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m));
    const out = await reasonOf(run(r).p);
    const e = out.e as Error & { cause?: unknown };
    expect(out.str).not.toContain(KEY);
    expect(out.msg).not.toContain(KEY);
    expect(e.stack ?? "").not.toContain(KEY);
    expect(e.cause).toBeUndefined();
    expect(JSON.stringify(e)).not.toContain(KEY);
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(KEY);
  });
});

describe("turn parsing", () => {
  it("returns several calls in order", async () => {
    const r = callsReply({ name: "a", args: { x: 1 } }, { name: "b", args: { y: 2 } }, { name: "a", args: { z: 3 } });
    expect(await run(r).p).toEqual({ text: null, calls: [{ name: "a", args: { x: 1 } }, { name: "b", args: { y: 2 } }, { name: "a", args: { z: 3 } }] });
  });
  it.each([["str"], [5], [null], [undefined], [[1, 2]]])("args %j becomes {}", async (args) => {
    expect((await run(callsReply({ name: "a", args })).p).calls).toEqual([{ name: "a", args: {} }]);
  });
  it("skips malformed parts and calls without a string name", async () => {
    const json = { candidates: [{ content: { parts: [null, 3, { functionCall: { name: 7 } }, { functionCall: { name: "ok", args: {} } }, { text: "a" }, { text: "b" }] } }] };
    expect(await run({ json }).p).toEqual({ text: "ab", calls: [{ name: "ok", args: {} }] });
  });
  it("caps text at 4000 characters", async () => {
    expect((await run(textReply("x".repeat(TEXT_CAP + 500))).p).text).toHaveLength(TEXT_CAP);
  });
  it("empty candidate content gives null text and no calls", async () => {
    expect(await run({ json: { candidates: [{ finishReason: "STOP" }] } }).p).toEqual({ text: null, calls: [] });
  });
});

describe("GEMINI_FAKE_URL guard", () => {
  const urlOf = async () => {
    const f = fakeGemini([textReply("ok")]);
    await generate({ ...base, fetchImpl: f.fetchImpl });
    return f.calls[0]!.url;
  };
  afterEach(() => vi.unstubAllEnvs());

  it("is ignored in production when E2E is unset", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PUBLIC_ORIGIN", "http://localhost:3000");
    vi.stubEnv("GEMINI_FAKE_URL", "http://127.0.0.1:9/fake");
    delete process.env.E2E;
    expect(await urlOf()).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent$/);
  });
  it("is refused on Cloud Run even with E2E=1", async () => {
    vi.stubEnv("PUBLIC_ORIGIN", "http://localhost:3000");
    vi.stubEnv("GEMINI_FAKE_URL", "http://127.0.0.1:9/fake");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E", "1");
    vi.stubEnv("K_SERVICE", "admin");
    await expect(urlOf()).rejects.toThrow("Cloud Run");
  });
  it("is used in production when E2E=1, and outside production", async () => {
    vi.stubEnv("PUBLIC_ORIGIN", "http://localhost:3000");
    vi.stubEnv("GEMINI_FAKE_URL", "http://127.0.0.1:9/fake");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E", "1");
    expect(await urlOf()).toBe("http://127.0.0.1:9/fake/gemini-2.5-flash:generateContent");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("E2E", "");
    expect(await urlOf()).toBe("http://127.0.0.1:9/fake/gemini-2.5-flash:generateContent");
  });
});
