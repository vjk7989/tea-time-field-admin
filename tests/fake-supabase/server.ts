// Runs the fake Supabase on 127.0.0.1:54339 for Playwright: `node tests/fake-supabase/server.ts`.
// /__fake/* are test-only control routes and never part of the app.
import { createServer } from "node:http";
import path from "node:path";
import { createFake, type FakeOptions } from "./handler.ts";

export const FAKE_PORT = 54339;

/** `user`: answer only calls made as that auth user id (others get an error, as if unstubbed), so a stub cannot leak into other specs.
 *  `errorsFor`: throw `values[args[arg]]` when the call's argument matches, so one stub serves success and error cases at once. */
type Stub = { result?: unknown; error?: { message?: string }; user?: string; errorsFor?: { arg: string; values: Record<string, string> } };

export function startServer(port = FAKE_PORT, options: FakeOptions = {}) {
  const fake = createFake(options);
  // Canned RPC responses set over HTTP (POST /__fake/rpc-stub/<name> with {result} or {error:{message}}).
  // They survive /__fake/reset so specs can register them once in beforeAll.
  // Several specs may stub the same RPC for different users at once (parallel workers): keep one stub per (name, user).
  const stubs = new Map<string, Map<string, Stub>>();
  const register = (name: string) =>
    fake.rpc(name, (args, ctx) => {
      const byUser = stubs.get(name);
      const stub = byUser?.get(ctx.user?.id ?? "") ?? byUser?.get("");
      if (!stub) throw new Error("not_stubbed");
      const bad = stub.errorsFor?.values[String(args[stub.errorsFor.arg])];
      if (bad) throw new Error(bad);
      if (stub.error) throw new Error(stub.error.message ?? "stub_error");
      return stub.result;
    });
  // Stand-in for public.set_officer_active (002): admin only, officers only.
  const registerRpcs = () => {
    registerOrderTotals();
    fake.rpc("set_officer_active", (args, { user }) => {
      if (user?.app_metadata.role !== "admin") throw new Error("not_admin");
      const row = (fake.state.tables.profiles ?? []).find((r) => r.id === args.p_id && r.role === "officer");
      if (!row) throw new Error("not_found");
      row.active = args.p_active === true;
    });
  };
  // Stand-in for public.order_totals_today (013): sums seeded order visits per officer (visits are matched to officers by attendance_id).
  const registerOrderTotals = () => fake.rpc("order_totals_today", (_args, { user }) => {
    if (user?.app_metadata.role !== "admin") throw new Error("not_admin");
    const officerOf = new Map((fake.state.tables.employee_today_v ?? []).map((v) => [v.attendance_id, v.id]));
    const sums = new Map<unknown, number>();
    for (const v of fake.state.tables.visits ?? []) {
      const officer = v.officer_id ?? officerOf.get(v.attendance_id);
      if (v.outcome === "order" && officer) sums.set(officer, (sums.get(officer) ?? 0) + (Number(v.order_value) || 0));
    }
    return [...sums].map(([officer_id, order_value]) => ({ officer_id, order_value }));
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
          for (const name of stubs.keys()) register(name);
          res.writeHead(204).end();
        } else if (route.startsWith("/__fake/rpc-stub/") && req.method === "POST") {
          const name = route.slice("/__fake/rpc-stub/".length);
          if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
            res.writeHead(400).end();
            return;
          }
          const stub = JSON.parse(body.toString("utf8") || "{}");
          if (!stubs.has(name)) stubs.set(name, new Map());
          stubs.get(name)!.set(typeof stub.user === "string" ? stub.user : "", stub);
          register(name);
          res.writeHead(204).end();
        } else {
          res.writeHead(404).end();
        }
        return;
      }
      // Signed object URLs (the fake hands out /object/sign/<bucket>/<path>?token=fake-...) open in a browser.
      const signed = /^\/storage\/v1\/object\/sign\/(.+)$/.exec(route);
      if (req.method === "GET" && signed) {
        let obj;
        try {
          obj = fake.state.storage[decodeURIComponent(signed[1] ?? "")];
        } catch {
          obj = undefined;
        }
        if (!obj || !(new URL(url).searchParams.get("token") ?? "").startsWith("fake-")) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": obj.contentType, "cache-control": "no-store" }).end(Buffer.from(obj.data, "base64"));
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
