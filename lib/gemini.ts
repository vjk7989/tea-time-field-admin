import "server-only";
import { env } from "@/lib/env";

export type Part = Record<string, unknown>;
export type Content = { role: "user" | "model"; parts: Part[] };
export type FunctionDecl = { name: string; description: string; parameters?: Record<string, unknown> };
export type ModelTurn = { text: string | null; calls: { name: string; args: Record<string, unknown> }[] };

export const TEXT_CAP = 4000;
const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/** GEMINI_FAKE_URL is a test-only override: honoured outside production, or when E2E=1. */
function baseUrl(): string {
  const fake = process.env.GEMINI_FAKE_URL;
  return fake && !process.env.K_SERVICE && (process.env.NODE_ENV !== "production" || process.env.E2E === "1") ? fake : BASE;
}

type Reason = "timeout" | "rate_limited" | "error" | "blocked";

/** The message is fixed per reason: it never carries the response body, the URL or the key. */
export class GeminiUnavailable extends Error {
  constructor(public reason: Reason) {
    super(`Gemini unavailable: ${reason}`);
    this.name = "GeminiUnavailable";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export async function generate(opts: {
  system: string;
  contents: Content[];
  functions: FunctionDecl[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ModelTurn> {
  const e = env();
  if (!e.GEMINI_API_KEY || !e.GEMINI_MODEL) throw new GeminiUnavailable("error");
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: opts.contents,
    generationConfig: { temperature: 0 },
  };
  if (opts.functions.length) {
    body.tools = [{ functionDeclarations: opts.functions }];
    body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 20_000);
  let json: unknown;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${baseUrl()}/${e.GEMINI_MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": e.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: ctl.signal,
      cache: "no-store",
    });
    if (res.status === 429) throw new GeminiUnavailable("rate_limited");
    if (!res.ok) throw new GeminiUnavailable("error");
    json = await res.json();
  } catch (err) {
    if (err instanceof GeminiUnavailable) throw err;
    // The original error is dropped on purpose: it can carry request details.
    throw new GeminiUnavailable(ctl.signal.aborted ? "timeout" : "error");
  } finally {
    clearTimeout(timer);
  }

  if (!isObj(json)) throw new GeminiUnavailable("error");
  if (isObj(json.promptFeedback) && json.promptFeedback.blockReason) throw new GeminiUnavailable("blocked");
  const cand = Array.isArray(json.candidates) ? json.candidates[0] : undefined;
  if (!isObj(cand)) throw new GeminiUnavailable("error");
  if (cand.finishReason === "SAFETY") throw new GeminiUnavailable("blocked");
  const parts = isObj(cand.content) && Array.isArray(cand.content.parts) ? cand.content.parts : [];
  let text = "";
  const calls: ModelTurn["calls"] = [];
  for (const p of parts) {
    if (!isObj(p)) continue;
    if (typeof p.text === "string") text += p.text;
    if (isObj(p.functionCall) && typeof p.functionCall.name === "string") {
      calls.push({ name: p.functionCall.name, args: isObj(p.functionCall.args) ? p.functionCall.args : {} });
    }
  }
  let end = TEXT_CAP;
  const last = text.charCodeAt(TEXT_CAP - 1); // never end on a lone high surrogate
  if (text.length > TEXT_CAP && last >= 0xd800 && last <= 0xdbff) end = TEXT_CAP - 1;
  return { text: text ? text.slice(0, end) : null, calls };
}

/** The role:"user" turn that returns a tool result to the model. */
export const functionResponse = (name: string, result: unknown): Content => ({
  role: "user",
  parts: [{ functionResponse: { name, response: { result } } }],
});
