// T3.7f edge cases (unit): panel source invariants, layout gating on assistantEnabled(), the closed panel's static markup,
// the GEMINI_FAKE_URL guard in lib/gemini, and the reply texts the panel shows for Gemini 429 / 500 / hang / network error.
// The e2e fake Gemini (e2e/fake-gemini-server.ts) cannot return 429/500/hang per request, so those are covered here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGemini, textReply, type FakeReply } from "./fake-gemini.ts";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", redirect: vi.fn(), notFound: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn(async () => ({ id: "a1" })), assertSameOrigin: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));
vi.mock("@/components/unread-badge", () => ({ UnreadBadge: () => null }));
vi.mock("@/app/(auth)/login/actions", () => ({ logout: vi.fn() }));
vi.mock("@/app/(admin)/assistant/actions", () => ({ sendMessage: vi.fn() }));

const { default: AdminLayout } = await import("@/app/(admin)/layout");
const { AssistantPanel } = await import("@/components/assistant-panel");
const { AssistantPanelBody } = await import("@/components/assistant-panel-body");
const { generate } = await import("@/lib/gemini");
const { answer, MSG_BUSY, MSG_DOWN } = await import("@/lib/assistant");

const ROOT = path.resolve(__dirname, "..");
const src = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const BODY = src("components/assistant-panel-body.tsx");
const SHELL = src("components/assistant-panel.tsx");

const k32 = Buffer.alloc(32, 7).toString("base64");
const ENV = {
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "a",
  SUPABASE_SERVICE_ROLE_KEY: "s",
  CSRF_SECRET: k32,
  FIELD_ASSIST_DATA_KEY: k32,
  FIELD_ASSIST_HASH_KEY: k32,
  GEMINI_API_KEY: "AIzaSy-panel-edge-canary-0007",
  GEMINI_MODEL: "gemini-2.5-flash",
};
const saved = { ...process.env };
beforeEach(() => void Object.assign(process.env, ENV));
afterEach(() => {
  process.env = { ...saved };
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("panel source (AC3, AC1)", () => {
  it.each([
    ["components/assistant-panel.tsx", SHELL],
    ["components/assistant-panel-body.tsx", BODY],
  ])("%s renders no raw HTML: no dangerouslySetInnerHTML, innerHTML or markdown renderer", (_f, s) => {
    expect(s).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML|outerHTML|insertAdjacentHTML/);
    expect(s).not.toMatch(/from\s+["'](?:react-markdown|marked|markdown-it|remark|rehype)[^"']*["']/);
  });

  it("the log is role=log with aria-live=polite", () => {
    expect(BODY).toMatch(/role="log"[^>]*aria-live="polite"/);
  });

  it("the textarea is capped at 500 characters", () => {
    expect(BODY).toMatch(/<textarea[\s\S]*?maxLength=\{500\}/);
  });

  it("Enter sends only without Shift and outside IME composition", () => {
    expect(BODY).toMatch(/e\.key === "Enter" && !e\.shiftKey && !e\.nativeEvent\.isComposing/);
  });

  it("the body is a separate client-only chunk (dynamic import, ssr:false)", () => {
    expect(SHELL).toMatch(/dynamic\(\s*\(\)\s*=>\s*import\("\.\/assistant-panel-body"\)[\s\S]*ssr:\s*false/);
    expect(SHELL).not.toMatch(/^import[^;]*assistant-panel-body/m); // no static import that would pull it into the page chunk
  });
});

// Walk the element tree the server layout returns (no rendering) and look for the panel.
function contains(node: ReactNode, type: unknown): boolean {
  if (Array.isArray(node)) return node.some((n) => contains(n, type));
  if (!isValidElement(node)) return false;
  const el = node as ReactElement<{ children?: ReactNode }>;
  return el.type === type || contains(el.props.children, type);
}
const layoutTree = async () => (await AdminLayout({ children: createElement("main"), drawer: null })) as ReactNode;

describe("layout gating (AC1)", () => {
  it("mounts the panel when both Gemini variables are set", async () => {
    expect(contains(await layoutTree(), AssistantPanel)).toBe(true);
  });
  it.each([
    ["no key", { GEMINI_API_KEY: undefined }],
    ["empty key", { GEMINI_API_KEY: "" }],
    ["neither", { GEMINI_API_KEY: undefined, GEMINI_MODEL: undefined }],
  ])("does not mount the panel with %s", async (_n, patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    expect(contains(await layoutTree(), AssistantPanel)).toBe(false);
  });
  // lib/env treats a key without a model as a configuration error (fail loud), not as "disabled".
  it.each([
    ["no model", { GEMINI_MODEL: undefined }],
    ["empty model", { GEMINI_MODEL: "" }],
  ])("a key with %s fails loudly instead of silently hiding the panel", async (_n, patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await expect(layoutTree()).rejects.toThrow(/GEMINI_MODEL/);
  });
});

describe("closed panel markup", () => {
  const html = renderToStaticMarkup(createElement(AssistantPanelBody));
  it("is only the Ask trigger and the bottom spacer: no dialog, log or textarea until opened", () => {
    expect(html).toMatch(/<button[^>]*>[\s\S]*Ask<\/button>/);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toMatch(/role="(dialog|log)"|<textarea/);
  });
  it("the spacer is aria-hidden, at least as tall as the button plus its bottom offset (h-20 = 80px), and server-rendered in the layout so nothing shifts when the lazy chunk arrives", () => {
    const layout = readFileSync(path.join(process.cwd(), "app/(admin)/layout.tsx"), "utf8");
    expect(layout).toMatch(/assistantEnabled\(\) && \([\s\S]*<div aria-hidden="true" className="h-20" \/>[\s\S]*<AssistantPanel \/>/);
    expect(html).not.toContain('class="h-20"');
  });
  it("the trigger sits above Leaflet's highest z-index (1000)", () => {
    const z = Number(/z-\[(\d+)\][^"]*">[\s\S]*Ask/.exec(html)?.[1]);
    expect(z).toBeGreaterThan(1000);
  });
});

describe("GEMINI_FAKE_URL guard (AC7)", () => {
  const FAKE = "http://127.0.0.1:9/fake";
  const BASE = /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent$/;
  const urlOf = async (env: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else vi.stubEnv(k, v);
    }
    vi.stubEnv("PUBLIC_ORIGIN", "http://localhost:3000");
    const f = fakeGemini([textReply("ok")]);
    await generate({ system: "s", contents: [{ role: "user", parts: [{ text: "hi" }] }], functions: [], fetchImpl: f.fetchImpl });
    return f.calls[0]!.url;
  };

  it.each([
    ["E2E unset", undefined],
    ["E2E empty", ""],
    ["E2E=0", "0"],
    ["E2E=true", "true"],
    ["E2E=yes", "yes"],
    ["E2E=' 1'", " 1"],
    ["E2E='1 '", "1 "],
    ["E2E=01", "01"],
  ])("is ignored in production with %s", async (_n, e2e) => {
    expect(await urlOf({ NODE_ENV: "production", E2E: e2e, GEMINI_FAKE_URL: FAKE })).toMatch(BASE);
  });

  it("an empty GEMINI_FAKE_URL never replaces the real endpoint, even outside production", async () => {
    expect(await urlOf({ NODE_ENV: "development", E2E: "1", GEMINI_FAKE_URL: "" })).toMatch(BASE);
  });
  it("production with E2E=1 but no GEMINI_FAKE_URL uses the real endpoint", async () => {
    expect(await urlOf({ NODE_ENV: "production", E2E: "1", GEMINI_FAKE_URL: undefined })).toMatch(BASE);
  });
  it("NODE_ENV=test (vitest) honours the fake", async () => {
    expect(await urlOf({ NODE_ENV: "test", E2E: undefined, GEMINI_FAKE_URL: FAKE })).toBe(`${FAKE}/gemini-2.5-flash:generateContent`);
  });
  it("the key is still sent as a header to the fake, never in the URL", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("GEMINI_FAKE_URL", FAKE);
    vi.stubEnv("PUBLIC_ORIGIN", "http://localhost:3000");
    const f = fakeGemini([textReply("ok")]);
    await generate({ system: "s", contents: [{ role: "user", parts: [{ text: "hi" }] }], functions: [], fetchImpl: f.fetchImpl });
    expect(f.calls[0]!.url).not.toContain(ENV.GEMINI_API_KEY);
    expect(f.calls[0]!.headers["x-goog-api-key"]).toBe(ENV.GEMINI_API_KEY);
  });
});

describe("what the panel shows when Gemini fails (text the panel renders as the bot reply)", () => {
  let n = 0;
  const ask = (r: FakeReply) => {
    const f = fakeGemini([r]);
    return answer("hello", `panel-edge:${++n}`, { db: {} as SupabaseClient, today: "2026-12-03", fetchImpl: f.fetchImpl });
  };

  it("429 → busy", async () => {
    expect((await ask({ status: 429 })).text).toBe(MSG_BUSY);
    expect(MSG_BUSY).toMatch(/^The assistant is busy/);
  });
  it.each([500, 502, 503])("%i → unavailable", async (status) => {
    expect((await ask({ status })).text).toBe(MSG_DOWN);
    expect(MSG_DOWN).toMatch(/unavailable/);
  });
  it("network error (fetch rejects) → unavailable", async () => {
    expect((await ask({ throws: new TypeError("fetch failed") })).text).toBe(MSG_DOWN);
  });
  it("a hung request times out → unavailable, with no choices", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = ask({ hang: true });
    await vi.advanceTimersByTimeAsync(60_000);
    const r = await p;
    expect(r.text).toBe(MSG_DOWN);
    expect(r.choices).toBeUndefined();
  });
  it("the error replies carry no HTML for the panel to mis-render", () => {
    for (const m of [MSG_BUSY, MSG_DOWN]) expect(m).not.toMatch(/[<>&]/);
  });
});
