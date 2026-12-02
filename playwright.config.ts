import { defineConfig, devices } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { ensureBuild } from "./e2e/ensure-build";

ensureBuild();

// Valid-shaped throwaway keys (base64 of 32 random bytes), generated per config load.
const key = () => randomBytes(32).toString("base64");

export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results/artifacts",
  fullyParallel: true,
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:3200", channel: "chrome" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], channel: "chrome", viewport: { width: 375, height: 812 }, hasTouch: true } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
  webServer: [
    {
      command: "node tests/fake-supabase/server.ts",
      url: "http://127.0.0.1:54339/__fake/health",
      reuseExistingServer: false,
    },
    {
      command: "pnpm start -p 3200",
      url: "http://127.0.0.1:3200",
      reuseExistingServer: false,
      timeout: 600_000,
      env: {
        SUPABASE_URL: "http://127.0.0.1:54339",
        SUPABASE_ANON_KEY: "canary-anon-key",
        SUPABASE_SERVICE_ROLE_KEY: "canary-service-key", // = FAKE_SERVICE_KEY in the fake
        CSRF_SECRET: key(),
        FIELD_ASSIST_DATA_KEY: key(),
        FIELD_ASSIST_HASH_KEY: key(),
      },
    },
  ],
});
