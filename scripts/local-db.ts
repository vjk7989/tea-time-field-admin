// Local Supabase-compatible server with data in a JSON file, so both Field Assist apps run with no real Supabase.
//   node --conditions=react-server scripts/local-db.ts [--port 54321] [--file G:\field-assist\local-data\db.json] [--reset]
// Local only: the keys are throwaway constants, never use them anywhere real.
import { DEMO_ADMIN_PASSWORD, DEMO_OFFICER_PASSWORD, startLocalDb } from "../local/db.ts";

const flag = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const port = Number(flag("port") ?? 54321);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be a port number");
const file = flag("file") ?? "G:\\field-assist\\local-data\\db.json";

const { fake, fresh, env, close } = startLocalDb({ file, port, reset: process.argv.includes("--reset") });
const profiles = fake.state.tables.profiles ?? [];
const name = (r: Record<string, unknown>) => String(r.username);
const officers = profiles.filter((p) => p.role === "officer" && p.active).slice(0, 3).map(name);
process.stdout.write(
  [
    `Local Supabase-compatible server on http://127.0.0.1:${port}, data in ${file} (${fresh ? "seeded with the demo dataset" : "loaded"}).`,
    "",
    "Env for both apps:",
    ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    "",
    `Admin login:   ${profiles.filter((p) => p.role === "admin").map(name).join(", ")} / ${DEMO_ADMIN_PASSWORD}`,
    `Officer login: ${officers.join(", ")} / ${DEMO_OFFICER_PASSWORD}`,
    "",
    "Ctrl+C stops it. --reset re-seeds the file. Demo data is dated from the day it was seeded.",
    "",
  ].join("\n"),
);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void close().then(() => process.exit(0)));
