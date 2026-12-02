// Injectable fetch fake for lib/gemini.ts. Never touches the network.
export type FakeReply = { status?: number; json?: unknown; text?: string; hang?: boolean; throws?: Error; echoRequest?: boolean };

export type Recorded = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

export function fakeGemini(replies: FakeReply[]) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const rec = { url: String(input), headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> };
    calls.push(rec);
    const r = replies[Math.min(calls.length - 1, replies.length - 1)] ?? {};
    if (r.throws) throw r.throws;
    if (r.hang) {
      await new Promise<never>((_, reject) => {
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener("abort", abort);
      });
    }
    // Real servers sometimes echo the request (including headers) in an error body.
    const payload = r.echoRequest ? { error: { message: JSON.stringify(rec) } } : (r.json ?? {});
    return new Response(r.text ?? JSON.stringify(payload), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export const textReply = (text: string): FakeReply => ({ json: { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] } });
export const callsReply = (...c: { name: string; args: unknown }[]): FakeReply => ({
  json: { candidates: [{ content: { role: "model", parts: c.map((x) => ({ functionCall: x })) }, finishReason: "STOP" }] },
});
