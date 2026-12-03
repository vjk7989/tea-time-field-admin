import { defineConfig, devices } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { ensureBuild } from "./e2e/ensure-build";

ensureBuild();

const APP = process.env.E2E_APP_PORT ?? "3200";
const FAKE = process.env.E2E_FAKE_PORT ?? "54339";
const GEM = Number(FAKE) + 1; // fake Gemini
const OFF = Number(APP) + 1; // second app instance, assistant disabled

// Valid-shaped throwaway keys (base64 of 32 random bytes), generated per config load.
const key = () => randomBytes(32).toString("base64");
// Workers re-load this config; the env var carries the data key to them so specs can encrypt fixtures for the app.
process.env.E2E_DATA_KEY ??= key();

const appEnv = {
  SUPABASE_URL: `http://127.0.0.1:${FAKE}`,
  SUPABASE_ANON_KEY: "canary-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "canary-service-key", // = FAKE_SERVICE_KEY in the fake
  PUBLIC_ORIGIN: `http://localhost:${APP}`,
  CSRF_SECRET: key(),
  FIELD_ASSIST_DATA_KEY: process.env.E2E_DATA_KEY,
  FIELD_ASSIST_HASH_KEY: key(),
};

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
      command: `node --input-type=module -e "import('./e2e/fake-gemini-server.ts').then((m) => m.startServer(${GEM}))"`,
      url: `http://127.0.0.1:${GEM}/__fake/health`,
      reuseExistingServer: false,
    },
    {
      command: `pnpm start -p ${APP}`,
      url: `http://127.0.0.1:${APP}`,
      reuseExistingServer: false,
      timeout: 600_000,
      env: { ...appEnv, GEMINI_API_KEY: "dummy-gemini-key", GEMINI_MODEL: "gemini-fake", E2E: "1", GEMINI_FAKE_URL: `http://127.0.0.1:${GEM}` },
    },
    {
      // Same app without the Gemini env: the assistant is disabled here.
      command: `pnpm start -p ${OFF}`,
      url: `http://127.0.0.1:${OFF}`,
      reuseExistingServer: false,
      timeout: 600_000,
      env: appEnv,
    },
  ],
});
