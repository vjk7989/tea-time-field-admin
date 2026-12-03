// Runs the fake Supabase on 127.0.0.1:54339 for Playwright: `node tests/fake-supabase/server.ts`.
// /__fake/* are test-only control routes and never part of the app.
import { createServer } from "node:http";
import path from "node:path";
import { createFake } from "./handler.ts";

export const FAKE_PORT = 54339;

export function startServer(port = FAKE_PORT) {
  const fake = createFake();
  // Stand-in for public.set_officer_active (002): admin only, officers only.
  const registerRpcs = () =>
    fake.rpc("set_officer_active", (args, { user }) => {
      if (user?.app_metadata.role !== "admin") throw new Error("not_admin");
      const row = (fake.state.tables.profiles ?? []).find((r) => r.id === args.p_id && r.role === "officer");
      if (!row) throw new Error("not_found");
      row.active = args.p_active === true;
    });
  registerRpcs();
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const url = `http://127.0.0.1:${port}${req.url ?? "/"}`;
      const route = new URL(url).pathname;
      if (route.startsWith("/__fake/")) {
        if (route === "/__fake/health") {
          res.writeHead(200).end("ok");
        } else if (route === "/__fake/seed" && req.method === "POST") {
          fake.seed(JSON.parse(body.toString("utf8") || "{}"));
          res.writeHead(204).end();
        } else if (route === "/__fake/reset" && req.method === "POST") {
          fake.reset();
          registerRpcs();
          res.writeHead(204).end();
        } else {
          res.writeHead(404).end();
        }
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const out = await fake.handle(new Request(url, { method: req.method, headers, body: hasBody ? body : undefined }));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch {
      res.writeHead(504).end();
    }
  });
  server.listen(port, "127.0.0.1");
  return { server, fake };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  startServer();
}
