import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@": __dirname } },
  // e2e/*.spec.ts are Playwright specs, not Vitest tests. tests/live/** has its own config (vitest.live.config.ts).
  test: { exclude: [...configDefaults.exclude, "e2e/**", "tests/live/**"] },
});
