import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { stripPrint } from "./strip-print";
import { afterAll, describe, expect, it, vi } from "vitest";

// layout.tsx needs next/font and next/headers, which only exist inside a Next request.
const nonceGet = vi.fn<(name: string) => string | null>(() => "n0nce-SHOULD-NOT-LEAK");
vi.mock("next/font/google", () => ({ Poppins: () => ({ variable: "poppins-var", className: "poppins-cls" }) }));
vi.mock("next/headers", () => ({ headers: async () => ({ get: nonceGet }) }));

const root = resolve(__dirname, "..");
const field = resolve(root, "../tea-time-field-user");
const haveField = existsSync(join(field, "components/ui"));
const manifestPath = join(__dirname, "ui-parity.manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  commit: string;
  files: Record<string, string>;
};
const keys = Object.keys(manifest.files);
const refresh =
  "kit changed: regenerate tests/ui-parity.manifest.json from tea-time-field-user (LF-normalised sha256 + field commit)";

const hashText = (s: string) => createHash("sha256").update(stripPrint(s.replace(/\r\n/g, "\n"))).digest("hex");
const hashFile = (p: string) => hashText(readFileSync(p, "utf8"));
const listUi = (repo: string) =>
  readdirSync(join(repo, "components/ui"))
    .map((f) => `components/ui/${f}`)
    .sort();
const manifestUi = keys.filter((k) => k.startsWith("components/ui/")).sort();

describe("manifest shape", () => {
  it("records the 40-hex field commit it was taken from", () => {
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("every hash is 64 lowercase hex chars", () => {
    for (const k of keys) expect(manifest.files[k], k).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is not empty and keys are sorted", () => {
    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toEqual([...keys].sort());
  });

  it("covers globals.css, lib/utils.ts, tea-time-mark.tsx, postcss.config.mjs and the ui kit", () => {
    for (const k of [
      "app/globals.css",
      "lib/utils.ts",
      "components/tea-time-mark.tsx",
      "postcss.config.mjs",
      "components/ui/card.tsx",
    ]) {
      expect(keys).toContain(k);
    }
    expect(manifestUi.length).toBeGreaterThanOrEqual(7);
  });

  it("does not list a separate switch.tsx (Switch is exported from card.tsx)", () => {
    expect(keys).not.toContain("components/ui/switch.tsx");
  });

  it("keys are repo-relative POSIX paths that stay inside the repo (Windows-safe)", () => {
    for (const k of keys) {
      expect(k, k).not.toMatch(/\\/);
      expect(k, k).not.toMatch(/^[A-Za-z]:|^\//);
      expect(k.split("/"), k).not.toContain("..");
      const abs = resolve(root, k);
      expect(isAbsolute(relative(root, abs)) || relative(root, abs).startsWith(".."), k).toBe(false);
    }
  });
});

describe("admin files match the committed manifest (always runs, no sibling needed)", () => {
  for (const k of keys) {
    it(`${k} exists and matches the manifest hash`, () => {
      const p = join(root, k);
      expect(existsSync(p), `${k} missing in admin`).toBe(true);
      expect(hashFile(p), `${k} drifted from field ${manifest.commit.slice(0, 7)}`).toBe(manifest.files[k]);
    });
  }

  it("admin components/ui has no extra files (any extension) beyond the manifest", () => {
    const extra = listUi(root).filter((f) => !manifestUi.includes(f));
    expect(extra).toEqual([]);
  });

  it("admin components/ui has no missing files from the manifest", () => {
    const have = listUi(root);
    expect(manifestUi.filter((f) => !have.includes(f))).toEqual([]);
  });
});

describe("line-ending normalisation", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ui-parity-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("CRLF and LF variants of the same text hash equal", () => {
    expect(hashText("a\r\nb\r\n")).toBe(hashText("a\nb\n"));
  });

  it("a real content change still hashes differently (no over-normalisation)", () => {
    expect(hashText("a\nb\n")).not.toBe(hashText("a\nc\n"));
    expect(hashText("a\nb\n")).not.toBe(hashText("a\nb \n"));
    expect(hashText("a\nb\n")).not.toBe(hashText("a\nb"));
    expect(hashText("a\n\nb\n")).not.toBe(hashText("a\nb\n"));
  });

  it("empty file hashes to the sha256 of the empty string", () => {
    expect(hashText("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  for (const k of ["app/globals.css", "components/ui/dialog.tsx", "lib/utils.ts"]) {
    it(`${k} matches the manifest whether checked out CRLF or LF`, () => {
      const lf = readFileSync(join(root, k), "utf8").replace(/\r\n/g, "\n");
      const crlfPath = join(tmp, "crlf");
      const lfPath = join(tmp, "lf");
      writeFileSync(crlfPath, lf.replace(/\n/g, "\r\n"));
      writeFileSync(lfPath, lf);
      expect(hashFile(crlfPath)).toBe(manifest.files[k]);
      expect(hashFile(lfPath)).toBe(manifest.files[k]);
    });
  }
});

describe.skipIf(!haveField)(`manifest is current with the sibling repo (${field})`, () => {
  for (const k of keys) {
    it(`${k}: manifest equals the field working-tree hash`, () => {
      const p = join(field, k);
      expect(existsSync(p), `${k} gone from field; ${refresh}`).toBe(true);
      expect(manifest.files[k], refresh).toBe(hashFile(p));
    });
  }

  it("field components/ui has no file the manifest lacks (new kit file forces a refresh)", () => {
    expect(listUi(field).filter((f) => !manifestUi.includes(f)), refresh).toEqual([]);
  });

  it("manifest lists no components/ui file the field repo no longer has", () => {
    const have = listUi(field);
    expect(manifestUi.filter((f) => !have.includes(f)), refresh).toEqual([]);
  });

  it("manifest hashes match the files at the recorded field commit", () => {
    let git: (args: string[]) => string;
    try {
      git = (args) => execFileSync("git", ["-C", field, ...args], { encoding: "utf8", stdio: "pipe" });
      git(["cat-file", "-e", `${manifest.commit}^{commit}`]);
    } catch {
      throw new Error(`commit ${manifest.commit} not found in ${field} (or git unavailable)`);
    }
    for (const k of keys) {
      expect(hashText(git(["show", `${manifest.commit}:${k}`])), k).toBe(manifest.files[k]);
    }
  });
});

describe("Switch lives in components/ui/card.tsx", () => {
  it("there is no separate components/ui/switch.tsx in admin", () => {
    expect(existsSync(join(root, "components/ui/switch.tsx"))).toBe(false);
  });

  it("card.tsx exports Switch built on its own role=\"switch\" button", async () => {
    const src = readFileSync(join(root, "components/ui/card.tsx"), "utf8");
    expect(src).toMatch(/role="switch"/);
    expect(src).toMatch(/export\s*\{[^}]*\bSwitch\b[^}]*\}/);
    const { Switch } = await import("@/components/ui/card");
    const off = renderToStaticMarkup(createElement(Switch, { "aria-label": "x" }));
    expect(off).toMatch(/<button[^>]*role="switch"/);
    expect(off).toContain('aria-checked="false"');
    const on = renderToStaticMarkup(createElement(Switch, { "aria-label": "x", defaultChecked: true }));
    expect(on).toContain('aria-checked="true"');
  });
});

describe("admin app/layout.tsx", () => {
  const src = readFileSync(join(root, "app/layout.tsx"), "utf8");

  it('sets <html lang="en">', () => {
    expect(src).toMatch(/<html[^>]*\blang="en"/);
  });

  it("loads Poppins via next/font/google and applies its variable", () => {
    expect(src).toMatch(/import\s*\{\s*Poppins\s*\}\s*from\s*"next\/font\/google"/);
    expect(src).toMatch(/className=\{poppins\.variable\}/);
    expect(src).not.toMatch(/fonts\.googleapis\.com|<link/);
  });

  it("has no inline script or style", () => {
    expect(src).not.toMatch(/<script|<style|dangerouslySetInnerHTML|style=\{/);
  });

  it("reads x-nonce from headers()", () => {
    expect(src).toMatch(/headers\(\)\)\.get\("x-nonce"\)/);
  });

  it("leaves the sidebar shell to app/(admin)/layout.tsx (T1.13)", () => {
    expect(src).not.toMatch(/<nav|href=|sidebar-shell/);
    expect(readFileSync(join(root, "app/(admin)/layout.tsx"), "utf8")).toMatch(/data-slot="sidebar-shell"/);
  });

  const render = async () => {
    const { default: RootLayout } = await import("@/app/layout");
    const el = (await RootLayout({ children: createElement("p", null, "child-content") })) as ReactElement;
    return renderToStaticMarkup(el);
  };

  it("renders lang, font variable and children; asks for x-nonce", async () => {
    nonceGet.mockClear();
    const html = await render();
    expect(nonceGet).toHaveBeenCalledWith("x-nonce");
    expect(html).toMatch(/<html[^>]*lang="en"/);
    expect(html).toContain("poppins-var");
    expect(html).toContain("<p>child-content</p>");
    expect(html).not.toMatch(/<script|<style/);
    expect(html).not.toContain("n0nce-SHOULD-NOT-LEAK");
  });

  it("still renders when x-nonce is absent (null)", async () => {
    nonceGet.mockReturnValueOnce(null);
    const html = await render();
    expect(html).toContain("<p>child-content</p>");
  });
});

describe("admin app/(admin)/page.tsx overview", () => {
  it("renders the Overview heading", async () => {
    vi.doMock("@/lib/supabase/server", () => ({ createSupabase: async () => ({}) }));
    vi.doMock("@/lib/live", () => ({ loadLive: async () => [] }));
    const { default: HomePage } = await import("@/app/(admin)/page");
    const html = renderToStaticMarkup(await HomePage());
    expect(html).toMatch(/<main[^>]*>/);
    expect(html).toMatch(/<h1[^>]*>Overview<\/h1>/);
  });
});
