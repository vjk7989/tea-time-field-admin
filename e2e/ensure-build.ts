import { execSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SOURCES = ["app", "components", "lib", "public", "middleware.ts", "instrumentation.ts", "next.config.ts", "package.json", "tsconfig.json"];

function newest(p: string): number {
  if (!existsSync(p)) return 0;
  const st = statSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  return Math.max(0, ...readdirSync(p).map((f) => newest(path.join(p, f))));
}

/**
 * Builds once, before Playwright starts `pnpm start`, unless .next/BUILD_ID is newer than every source file.
 * Called from playwright.config.ts (globalSetup runs after the webServers start, too late for `next start`).
 */
export function ensureBuild() {
  const id = path.join(".next", "BUILD_ID");
  if (existsSync(id) && statSync(id).mtimeMs >= Math.max(...SOURCES.map(newest))) return;
  execSync("pnpm build", { stdio: "inherit" });
}
