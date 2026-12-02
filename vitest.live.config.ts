import { defineConfig } from "vitest/config";

// Live suite (T4.2b): only runs against a dev Supabase project, see tests/live/setup.ts.
// Without FA_LIVE=1 and FA_LIVE_PROJECT_IS_DEV=yes every test is skipped and the run exits 0.
export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@": __dirname } },
  test: {
    include: ["tests/live/**/*.live.test.ts"],
    fileParallelism: false, // the files share one project; each cleans up its own users
    testTimeout: 60_000,
    hookTimeout: 120_000,
    passWithNoTests: false,
  },
});
