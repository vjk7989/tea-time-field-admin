import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@": __dirname } },
  // e2e/*.spec.ts are Playwright specs, not Vitest tests. tests/live/** has its own config (vitest.live.config.ts).
  // 20 s: the 1000-request CSP test and the git-backed parity test exceed 5 s when several lanes build at once.
  test: { exclude: [...configDefaults.exclude, "e2e/**", "tests/live/**"], testTimeout: 20_000 },
});
