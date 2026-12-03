import { BASE_STATE, seed } from "./helpers";

// Extra accounts for e2e/login-edge.spec.ts. Each is used by one test only (some are mutated: deactivated,
// role-changed, rate-limited), so they never collide with the shared accounts in helpers.ts.
const EDGE = ["edge.inact", "edge.role", "edge.victim", "edge.mallory", "edge.enum", "edge.rl1", "edge.rl2", "edge.ipok", "edge.csrf", "edge.tabs", "edge.flags", "edge.shell", "rep.admin"];
const DOMAIN = "users.field-assist.internal";
const edge = EDGE.map((username, i) => {
  const id = `00000000-0000-4000-8000-0000000e${String(i).padStart(4, "0")}`;
  return {
    user: { id, email: `${username}@${DOMAIN}`, password: "password", app_metadata: { role: "admin" }, user_metadata: {} },
    profile: { id, username, full_name: "Edge Admin", role: "admin", hq: null, active: true },
  };
});

export default async function globalSetup() {
  await seed({
    ...BASE_STATE,
    users: [...BASE_STATE.users, ...edge.map((a) => a.user)],
    tables: { ...BASE_STATE.tables, profiles: [...BASE_STATE.tables.profiles, ...edge.map((a) => a.profile)] },
  });
}
