import { BASE_STATE, seed } from "./helpers";

// Extra accounts for e2e/login-edge.spec.ts. Each is used by one test only (some are mutated: deactivated,
// role-changed, rate-limited), so they never collide with the shared accounts in helpers.ts.
const EDGE = ["edge.inact", "edge.role", "edge.victim", "edge.mallory", "edge.enum", "edge.rl1", "edge.rl2", "edge.rl3", "edge.rl3", "edge.ipok", "edge.csrf", "edge.tabs", "edge.flags", "edge.shell", "rep.admin"];
const DOMAIN = "users.field-assist.internal";
const edge = EDGE.map((username, i) => {
  const id = `00000000-0000-4000-8000-0000000e${String(i).padStart(4, "0")}`;
  return {
    user: { id, email: `${username}@${DOMAIN}`, password: "password", app_metadata: { role: "admin" }, user_metadata: {} },
    profile: { id, username, full_name: "Edge Admin", role: "admin", hq: null, active: true },
  };
});

// Extra accounts for e2e/accounts-edge.spec.ts (T1.6). Each is used by one test only; officers are toggled or reset.
const XSS_NAME = '<img src=x onerror="window.__xss=1">';
const XSS_HQ = "<script>window.__xss=2</script>";
const ACC: [string, "admin" | "officer", boolean, string?, string?][] = [
  ["acc.adm", "admin", true],
  ["acc.rl", "admin", true],
  ["acc.csrf", "admin", true],
  ["acc.goneadm", "admin", false],
  ["acc.xss", "officer", true, XSS_NAME, XSS_HQ],
  ["acc.focus", "officer", true],
  ["acc.login", "officer", true],
  ["acc.target", "officer", true],
  ["acc.offck", "officer", true],
  ["acc.reset", "officer", true],
  ["acc.pwleak", "officer", true],
];
const acc = ACC.map(([username, role, active, fullName, hq], i) => {
  const id = `00000000-0000-4000-8000-0000000ac0${String(i).padStart(2, "0")}`;
  return {
    user: { id, email: `${username}@${DOMAIN}`, password: "password", app_metadata: { role }, user_metadata: {} },
    profile: { id, username, full_name: fullName ?? "Acc Edge", role, hq: hq ?? null, active },
  };
});
const extra = [...edge, ...acc];

// Two officers sharing a first name, for the assistant spec (ambiguous-name choices).
const RAVI = ["Ravi Kumar", "Ravi Shankar"].map((full_name, i) => ({
  id: `00000000-0000-4000-8000-00000000b00${i + 1}`,
  username: full_name.toLowerCase().replace(" ", "."),
  full_name,
  role: "officer",
  hq: "Chennai",
  active: true,
}));

export default async function globalSetup() {
  await seed({
    ...BASE_STATE,
    users: [...BASE_STATE.users, ...extra.map((a) => a.user)],
    tables: { ...BASE_STATE.tables, profiles: [...BASE_STATE.tables.profiles, ...extra.map((a) => a.profile), ...RAVI] },
  });
}
