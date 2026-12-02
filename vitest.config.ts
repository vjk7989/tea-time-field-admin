import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  resolve: { alias: { "@": __dirname } },
  // e2e/*.spec.ts are Playwright specs (T1.10), not Vitest tests.
  test: { exclude: [...configDefaults.exclude, "e2e/**"] },
});
