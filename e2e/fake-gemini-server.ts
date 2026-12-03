// Canned Gemini for e2e (GEMINI_FAKE_URL). Stateless: decides from the request's last turn.
import { createServer } from "node:http";

type Part = { text?: string; functionResponse?: unknown };
const call = (name: string, args: unknown) => ({ functionCall: { name, args } });
const reply = (...parts: unknown[]) => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });

export function startServer(port: number) {
  const server = createServer((req, res) => {
    if (req.url === "/__fake/health") return void res.end("ok");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let parts: Part[] = [];
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { contents?: { parts?: Part[] }[] };
        parts = body.contents?.at(-1)?.parts ?? [];
      } catch {
        // fall through to the default reply
      }
      const msg = parts.map((p) => p.text ?? "").join("");
      let out;
      if (parts.some((p) => p.functionResponse)) out = reply({ text: "Here you go." });
      else if (/ravi/i.test(msg)) out = reply(call("resolve_officer", { query: "Ravi" }));
      else if (/zzqx/i.test(msg)) out = reply(call("resolve_officer", { query: "Zzqx Nobody" }));
      else if (/total sales/i.test(msg)) out = reply(call("sales_summary", { period: "this_month" }));
      else out = reply({ text: "Hello from the fake assistant." });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  server.listen(port, "127.0.0.1");
  return server;
}
