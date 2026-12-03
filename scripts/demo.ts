// Local demo: fake Supabase on 127.0.0.1 seeded with the demo dataset, for `pnpm dev` or `pnpm start`.
//   node --conditions=react-server scripts/demo.ts [--port 54399] [--app-port 3800]
// (--conditions=react-server lets lib/crypto's `server-only` import load outside Next.)
// Local only: the keys below are throwaway constants, never use them anywhere real.
import { createHash } from "node:crypto";
import path from "node:path";
import { generateDemo } from "../demo/data.ts";
import { DEMO_ADMIN_PASSWORD, DEMO_EMAIL_DOMAIN, demoState, registerDemoRpcs } from "../demo/fake.ts";
import { FAKE_ANON_KEY, FAKE_SERVICE_KEY } from "../tests/fake-supabase/handler.ts";
import { startServer } from "../tests/fake-supabase/server.ts";

const key = (label: string) => createHash("sha256").update(`field-assist-local-demo:${label}`).digest();
export const DEMO_KEYS = { data: key("data"), hash: key("hash"), csrf: key("csrf") };

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  if (!Number.isInteger(v) || v < 1 || v > 65535) throw new Error(`--${name} must be a port number`);
  return v;
}

export function startDemo(port: number, appPort: number) {
  const { server, fake } = startServer(port);
  const demo = generateDemo({ dataKey: DEMO_KEYS.data, hashKey: DEMO_KEYS.hash });
  fake.seed(demoState(demo));
  registerDemoRpcs(fake);
  const env = {
    SUPABASE_URL: `http://127.0.0.1:${port}`,
    SUPABASE_ANON_KEY: FAKE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: FAKE_SERVICE_KEY,
    PUBLIC_ORIGIN: `http://localhost:${appPort}`,
    CSRF_SECRET: DEMO_KEYS.csrf.toString("base64"),
    FIELD_ASSIST_DATA_KEY: DEMO_KEYS.data.toString("base64"),
    FIELD_ASSIST_HASH_KEY: DEMO_KEYS.hash.toString("base64"),
  };
  return { server, fake, demo, env };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const port = arg("port", 54399);
  const appPort = arg("app-port", 3800);
  const { demo, env } = startDemo(port, appPort);
  const ps = Object.entries(env).map(([k, v]) => `$env:${k}='${v}'`).join("; ");
  process.stdout.write(
    [
      `Demo Supabase (fake) on http://127.0.0.1:${port}: ${demo.profiles.length} profiles, ${demo.shops.length} shops, ${demo.visits.length} visits, ${demo.location_pings.length} pings, ${demo.daily_reports.length} reports (${demo.days[0]} to ${demo.today}).`,
      "",
      "In a second PowerShell window, in the admin repo, run:",
      `${ps}; pnpm dev -p ${appPort}`,
      "",
      `Open http://localhost:${appPort}/login  username: ${demo.admin.username}  password: ${DEMO_ADMIN_PASSWORD}`,
      `(officer logins are refused by the admin app; accounts are <username>@${DEMO_EMAIL_DOMAIN} in the fake)`,
      "Ctrl+C stops the demo server. Data is in memory and regenerated on every start.",
      "",
    ].join("\n"),
  );
}
