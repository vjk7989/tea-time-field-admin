import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripPrint } from "./strip-print";

const root = resolve(__dirname, "..");
const field = resolve(root, "../tea-time-field-user");
const have = existsSync(field);
const manifest = JSON.parse(readFileSync(join(__dirname, "ui-parity.manifest.json"), "utf8")) as {
  commit: string;
  files: Record<string, string>;
};

// The admin-only `@media print` block (T3.5b) is skipped. Hash LF-normalised text so a CRLF checkout (core.autocrlf=true on Windows) is not reported as drift.
const sha = (p: string) =>
  createHash("sha256").update(stripPrint(readFileSync(p, "utf8").replace(/\r\n/g, "\n"))).digest("hex");
const uiFiles = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".tsx")).sort() : [];
const manifestUi = Object.keys(manifest.files)
  .filter((k) => k.startsWith("components/ui/"))
  .map((k) => k.slice("components/ui/".length))
  .sort();

// No silent skip: without the sibling repo (CI / Cloud Build clone) parity is checked against the
// committed manifest (tests/ui-parity.manifest.json, taken from field commit `manifest.commit`).
const source = have
  ? "../tea-time-field-user"
  : `tests/ui-parity.manifest.json (field ${manifest.commit.slice(0, 7)}; sibling repo missing at ${field})`;
const expected = (rel: string) => (have ? sha(join(field, rel)) : manifest.files[rel]);
const expectedUi = have ? uiFiles(join(field, "components/ui")) : manifestUi;

describe(`UI kit parity with ${source}`, () => {
  it("app/globals.css is identical", () => {
    expect(sha(join(root, "app/globals.css"))).toBe(expected("app/globals.css"));
  });

  it("components/ui/*.tsx set matches the field repo", () => {
    expect(uiFiles(join(root, "components/ui"))).toEqual(expectedUi);
  });

  for (const f of expectedUi) {
    it(`components/ui/${f} is identical`, () => {
      expect(sha(join(root, "components/ui", f))).toBe(expected(`components/ui/${f}`));
    });
  }
});
