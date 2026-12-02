import { defineConfig, devices } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { ensureBuild } from "./e2e/ensure-build";

ensureBuild();

const APP = process.env.E2E_APP_PORT ?? "3200";
const FAKE = process.env.E2E_FAKE_PORT ?? "54339";

// Valid-shaped throwaway keys (base64 of 32 random bytes), generated per config load.
const key = () => randomBytes(32).toString("base64");
// Workers re-load this config; the env var carries the data key to them so specs can encrypt fixtures for the app.
process.env.E2E_DATA_KEY ??= key();

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  outputDir: "test-results/artifacts",
  fullyParallel: true,
  reporter: "list",
  use: { baseURL: `http://localhost:${APP}`, channel: "chrome" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], channel: "chrome", viewport: { width: 375, height: 812 }, hasTouch: true } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
  webServer: [
    {
      command: `node --input-type=module -e "import('./tests/fake-supabase/server.ts').then((m) => m.startServer(${FAKE}))"`,
      url: `http://127.0.0.1:${FAKE}/__fake/health`,
      reuseExistingServer: false,
    },
    {
      command: `pnpm start -p ${APP}`,
      url: `http://127.0.0.1:${APP}`,
      reuseExistingServer: false,
      timeout: 600_000,
      env: {
        SUPABASE_URL: `http://127.0.0.1:${FAKE}`,
        SUPABASE_ANON_KEY: "canary-anon-key",
        SUPABASE_SERVICE_ROLE_KEY: "canary-service-key", // = FAKE_SERVICE_KEY in the fake
        PUBLIC_ORIGIN: `http://localhost:${APP}`,
        CSRF_SECRET: key(),
        FIELD_ASSIST_DATA_KEY: process.env.E2E_DATA_KEY,
        FIELD_ASSIST_HASH_KEY: key(),
      },
    },
  ],
});
