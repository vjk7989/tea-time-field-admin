// Local Supabase-compatible server backed by one JSON file: the fake from tests/fake-supabase plus the field RPCs,
// computed views, RLS stand-in policies and persistence. Local only: the keys are the throwaway ones from scripts/demo.ts.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateDemo, istDateOf } from "../demo/data.ts";
import { DEMO_ADMIN_PASSWORD, DEMO_OFFICER_PASSWORD, demoState, registerDemoRpcs } from "../demo/fake.ts";
import { DEMO_KEYS } from "../scripts/demo.ts";
import { FAKE_ANON_KEY, FAKE_SERVICE_KEY, ownerPolicy, type FakeState, type Policy } from "../tests/fake-supabase/handler.ts";
import { startServer } from "../tests/fake-supabase/server.ts";
import { autoReports, registerFieldRpcs } from "./rpcs.ts";
import { rebuildViews, VIEW_TABLES } from "./views.ts";

const SAVE_DEBOUNCE_MS = 300;
const AUTO_REPORT_EVERY_MS = 60_000;
const AUTO_REPORT_FROM_HOUR_IST = 21;

// Officers see and write only their own rows, admins see all (ownerPolicy). Storage: the fake already limits
// writes to the caller's own `<bucket>/<uid>/` folder, which is where the field app puts every upload.
const policies: Record<string, Policy> = {
  attendance: ownerPolicy("officer_id"),
  photos: ownerPolicy("officer_id"),
  visits: ownerPolicy("officer_id"),
  visits_v: ownerPolicy("officer_id"),
  location_pings: ownerPolicy("officer_id"),
  daily_reports: ownerPolicy("officer_id"),
  profiles: ownerPolicy("id"),
  employee_today_v: ownerPolicy("id"),
  shops: () => true,
  tracker_devices: () => false, // security-definer functions only (014)
};

export const localEnv = (port: number) => ({
  SUPABASE_URL: `http://127.0.0.1:${port}`,
  SUPABASE_ANON_KEY: FAKE_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: FAKE_SERVICE_KEY,
  CSRF_SECRET: DEMO_KEYS.csrf.toString("base64"),
  FIELD_ASSIST_DATA_KEY: DEMO_KEYS.data.toString("base64"),
  FIELD_ASSIST_HASH_KEY: DEMO_KEYS.hash.toString("base64"),
});

export { DEMO_ADMIN_PASSWORD, DEMO_OFFICER_PASSWORD };

export function startLocalDb(opts: { file: string; port: number; reset?: boolean }) {
  const { file, port } = opts;
  const fresh = opts.reset || !existsSync(file);
  const initial: Partial<FakeState> = fresh
    ? demoState(generateDemo({ dataKey: DEMO_KEYS.data, hashKey: DEMO_KEYS.hash }))
    : JSON.parse(readFileSync(file, "utf8"));

  const { server, fake } = startServer(port, { ...initial, policies });
  for (const v of VIEW_TABLES) delete fake.state.tables[v];
  registerDemoRpcs(fake);
  registerFieldRpcs(fake);
  // 013 order_totals_today: today's (IST) order value per officer (the shared stand-in sums every day).
  fake.rpc("order_totals_today", (_args, { user }) => {
    if (user?.app_metadata.role !== "admin") throw new Error("not_admin");
    const today = istDateOf(Date.now());
    const sums = new Map<unknown, number>();
    for (const v of fake.state.tables.visits ?? []) {
      if (v.outcome === "order" && istDateOf(Date.parse(String(v.created_at))) === today) sums.set(v.officer_id, (sums.get(v.officer_id) ?? 0) + (Number(v.order_value) || 0));
    }
    return [...sums].map(([officer_id, order_value]) => ({ officer_id, order_value }));
  });

  let timer: NodeJS.Timeout | null = null;
  const saveNow = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const { users, tables, storage, sessions } = fake.state;
    const stored = Object.fromEntries(Object.entries(tables).filter(([name]) => !(VIEW_TABLES as readonly string[]).includes(name)));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ users, tables: stored, storage, sessions }));
    renameSync(`${file}.tmp`, file);
  };
  const saveSoon = () => {
    timer ??= setTimeout(saveNow, SAVE_DEBOUNCE_MS);
  };
  if (fresh) saveNow();

  // Views are computed before every request; a successful write request schedules a save.
  const handle = fake.handle;
  fake.handle = async (req) => {
    rebuildViews(fake.state, new Date());
    const res = await handle(req);
    if (req.method !== "GET" && req.method !== "HEAD" && res.status < 400) saveSoon();
    return res;
  };

  const auto = setInterval(() => {
    const now = new Date();
    if (new Date(now.getTime() + 330 * 60_000).getUTCHours() >= AUTO_REPORT_FROM_HOUR_IST && autoReports(fake, now) > 0) saveSoon();
  }, AUTO_REPORT_EVERY_MS);
  auto.unref();

  return {
    server,
    fake,
    fresh,
    env: localEnv(port),
    close: async () => {
      clearInterval(auto);
      if (timer) saveNow();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
