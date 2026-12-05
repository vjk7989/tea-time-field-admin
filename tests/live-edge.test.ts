// T3.2 edge cases: /api/live (auth refusals, methods, no-store, rate limit boundary, exact key allow-list,
// upstream failure → 503), loadLive data (NaN, IST midnight, paise sums), the LiveMap polling loop under fake
// timers (first poll at 20 s, hidden pause, resume without burst, no overlap, error banner + recovery, unmount),
// and the server-rendered markup (empty state, bad coordinates, inert HTML names, KPI sums, no style attribute).
// The polling effect is driven by calling the component with captured hooks (react is partially mocked); no DOM
// library is installed, so `document` is a small EventTarget stub.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHmac } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
let current: SupabaseClient;
vi.mock("@/lib/supabase/server", () => ({ createSupabase: async () => current }));

// Hook capture: while `hook.capture` is on, LiveMap's hooks are recorded instead of run by React.
const hook = vi.hoisted(() => ({
  capture: false,
  effects: [] as (() => void | (() => void))[],
  setters: [] as ((v: unknown) => void)[],
}));
vi.mock("react", async (orig) => {
  const R = await orig<typeof import("react")>();
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) =>
    hook.capture ? void hook.effects.push(fn) : R.useEffect(fn, deps)) as typeof R.useEffect;
  const useState = ((init: unknown) => {
    if (!hook.capture) return R.useState(init);
    const set = vi.fn();
    hook.setters.push(set);
    return [typeof init === "function" ? (init as () => unknown)() : init, set];
  }) as typeof R.useState;
  const useRef = ((init: unknown) => (hook.capture ? { current: init } : R.useRef(init))) as typeof R.useRef;
  const mod = { ...R, useEffect, useState, useRef };
  return { ...mod, default: mod };
});

import { GET } from "@/app/api/live/route";
import * as routeModule from "@/app/api/live/route";
import { LiveMap } from "@/components/live-map";
import { formatInr } from "@/lib/charts";
import type { LiveRow } from "@/lib/live";

const ALLOWED = ["id", "name", "lat", "lng", "last_seen", "status", "visits", "orders", "location_off_since", "order_value"].sort();
const ATT = "00000000-0000-4000-8000-0000000e7c01";
const view = (o: Record<string, unknown>) => ({
  active: true,
  attendance_id: null,
  visits_today: 0,
  orders_today: 0,
  last_lat: null,
  last_lng: null,
  last_seen: null,
  location_off_since: null,
  status: "not_checked_in",
  ...o,
});

let n = 0;
async function client(role: "admin" | "officer" | null, opts: { active?: boolean } = {}) {
  n += 1;
  const fake = createFake({ anonKey: "k" });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  let id: string | undefined;
  if (role) {
    const u = fake.addUser({ email: `edge${n}@users.field-assist.internal`, password: "pw-good", role });
    id = u.id;
    fake.state.tables.profiles = [{ id: u.id, username: `edge${n}`, full_name: "Edge", role, hq: null, active: opts.active ?? true }];
    await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
  }
  return { fake, db, id };
}

/** A client whose stored session carries the given access token (never issued by the fake). */
function withToken(token: string) {
  const fake = createFake({ anonKey: "k" });
  const store = new Map<string, string>();
  const user = { id: "00000000-0000-4000-8000-00000000f0f0", aud: "authenticated", role: "authenticated", app_metadata: { role: "admin" }, user_metadata: {} };
  store.set(
    "sk",
    JSON.stringify({ access_token: token, refresh_token: "nope", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user }),
  );
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: {
      storageKey: "sk",
      storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  return { fake, db };
}
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const forged = (alg: string, secret: string | null) => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const head = `${b64u({ alg, typ: "JWT" })}.${b64u({ sub: "00000000-0000-4000-8000-00000000f0f0", role: "authenticated", app_metadata: { role: "admin" }, exp })}`;
  return `${head}.${secret ? createHmac("sha256", secret).update(head).digest("base64url") : ""}`;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/api/live refusals", () => {
  const refused = async (res: Response) => {
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("location")).toBeNull(); // JSON, not a redirect
    expect(await res.json()).toEqual({ error: "unauthorized" });
  };

  it("anonymous: 401 JSON, not a redirect", async () => {
    current = (await client(null)).db;
    await refused(await GET());
  });

  it("an officer session is refused", async () => {
    current = (await client("officer")).db;
    await refused(await GET());
  });

  it("a user with no role claim is refused", async () => {
    const { fake, db } = await client(null);
    const u = fake.addUser({ email: "norole@users.field-assist.internal", password: "pw-good" });
    await db.auth.signInWithPassword({ email: u.email, password: "pw-good" });
    current = db;
    await refused(await GET());
  });

  it("a deactivated admin (profiles.active = false) is refused", async () => {
    const { fake, db } = await client("admin", { active: false });
    fake.state.tables.employee_today_v = [view({ id: "a", full_name: "Hidden Officer" })];
    current = db;
    const res = await GET();
    expect([401, 403]).toContain(res.status);
    expect(await res.text()).not.toContain("Hidden Officer");
  });

  it("a forged admin JWT (wrong secret, alg none) is refused", async () => {
    for (const token of [forged("HS256", "not-the-secret"), forged("none", null)]) {
      const { fake, db } = withToken(token);
      fake.state.tables.employee_today_v = [view({ id: "a", full_name: "Hidden Officer" })];
      current = db;
      await refused(await GET());
    }
  });

  it("only GET is exported, so Next answers other methods with 405", () => {
    const mod = routeModule as Record<string, unknown>;
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(mod[m]).toBeUndefined();
    expect(typeof mod.GET).toBe("function");
  });
});

describe("/api/live rate limit", () => {
  it("30th request passes, 31st is 429 with Retry-After in 1..60 and no-store; the window then reopens", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T06:00:00Z"));
    current = (await client("admin")).db;
    for (let i = 1; i <= 30; i++) expect((await GET()).status, `request ${i}`).toBe(200);
    const res = await GET();
    expect(res.status).toBe(429);
    const ra = Number(res.headers.get("retry-after"));
    expect(Number.isInteger(ra)).toBe(true);
    expect(ra).toBeGreaterThanOrEqual(1);
    expect(ra).toBeLessThanOrEqual(60);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    vi.setSystemTime(new Date("2026-12-03T06:00:59Z"));
    expect((await GET()).status).toBe(429); // still inside the window
    vi.setSystemTime(new Date("2026-12-03T06:01:01Z"));
    expect((await GET()).status).toBe(200);
  });
});

describe("/api/live body", () => {
  it("allow-lists the keys exactly: no phone, selfie path, summary or other view columns", async () => {
    const { fake, db } = await client("admin");
    current = db;
    fake.state.tables.employee_today_v = [
      view({
        id: "a",
        full_name: "Ravi Kumar",
        username: "ravi.k",
        hq: "Salem",
        phone: "+919876543210",
        phone_enc: "enc:SECRETPHONE",
        selfie_path: "attendance/SELFIEPATH.jpg",
        summary: "SECRETSUMMARY",
        beat: "BEAT-7",
        distributor_name: "DISTRIB",
        checked_in_at: "2026-12-03T03:00:00Z",
        status: "working",
        last_lat: 11.66,
        last_lng: 78.15,
        last_seen: new Date().toISOString(),
      }),
      view({ id: "b", full_name: "Zed" }),
    ];
    const res = await GET();
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const secret of ["9876543210", "SECRETPHONE", "SELFIEPATH", "SECRETSUMMARY", "BEAT-7", "DISTRIB", "ravi.k", "Salem"]) expect(text).not.toContain(secret);
    const body = JSON.parse(text) as Record<string, unknown>[];
    expect(body).toHaveLength(2);
    for (const r of body) expect(Object.keys(r).sort()).toEqual(ALLOWED);
  });

  it("NaN coordinates reach the client as null, never as NaN", async () => {
    const { fake, db } = await client("admin");
    current = db;
    fake.state.tables.employee_today_v = [view({ id: "a", full_name: "Nan Lat", last_lat: Number.NaN, last_lng: Number.NaN })];
    const text = await (await GET()).text();
    expect(text).not.toContain("NaN");
    expect(JSON.parse(text)[0]).toMatchObject({ lat: null, lng: null });
  });

  it("order value counts only today's (IST) orders: 23:59:59 IST yesterday is out, 00:00:00 IST today is in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T20:00:00Z")); // 01:30 IST on 3 Dec
    const { fake, db } = await client("admin");
    current = db;
    fake.state.tables.employee_today_v = [view({ id: "a", full_name: "A", attendance_id: ATT, status: "working" })];
    fake.state.tables.visits = [
      { attendance_id: ATT, outcome: "order", order_value: 1000, created_at: "2026-12-02T18:29:59.000Z" },
      { attendance_id: ATT, outcome: "order", order_value: 250, created_at: "2026-12-02T18:30:00.000Z" },
      { attendance_id: ATT, outcome: "order", order_value: 5, created_at: "2026-12-02T19:59:00.000Z" },
    ];
    const body = (await (await GET()).json()) as LiveRow[];
    expect(body[0]!.order_value).toBe(255);
  });

  it("paise survive the sum; null, non-order and other officers' visits add nothing", async () => {
    const { fake, db } = await client("admin");
    current = db;
    const other = "00000000-0000-4000-8000-0000000e7c02";
    const t = new Date().toISOString();
    fake.state.tables.employee_today_v = [
      view({ id: "a", full_name: "A", attendance_id: ATT, status: "working" }),
      view({ id: "b", full_name: "B", attendance_id: null }),
    ];
    fake.state.tables.visits = [
      { attendance_id: ATT, outcome: "order", order_value: 100.5, created_at: t },
      { attendance_id: ATT, outcome: "order", order_value: 200.25, created_at: t },
      { attendance_id: ATT, outcome: "order", order_value: null, created_at: t },
      { attendance_id: ATT, outcome: "not_converted", order_value: 999, created_at: t },
      { attendance_id: other, outcome: "order", order_value: 7000, created_at: t },
      { attendance_id: null, outcome: "order", order_value: 50, created_at: t },
    ];
    const body = (await (await GET()).json()) as LiveRow[];
    expect(body.find((r) => r.id === "a")!.order_value).toBeCloseTo(300.75, 2);
    expect(body.find((r) => r.id === "b")!.order_value).toBe(0);
  });

  it("duplicate names come back as separate rows", async () => {
    const { fake, db } = await client("admin");
    current = db;
    fake.state.tables.employee_today_v = [view({ id: "x1", full_name: "Same Name" }), view({ id: "x2", full_name: "Same Name" })];
    const body = (await (await GET()).json()) as LiveRow[];
    expect(body.map((r) => r.id).sort()).toEqual(["x1", "x2"]);
  });
});

describe("/api/live upstream failure", () => {
  const unavailable = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toMatch(/injected|timed out|PGRST|employee_today_v|visits|stack/i);
    expect(JSON.parse(text)).toEqual({ error: "unavailable" });
  };

  it("a PostgREST error on the view gives 503 with no internals", async () => {
    const { fake, db } = await client("admin");
    current = db;
    fake.failNext("/rest/v1/employee_today_v", { status: 500 });
    await unavailable(await GET());
  });

  it("a PostgREST error on visits gives 503", async () => {
    const { fake, db } = await client("admin");
    current = db;
    for (let i = 0; i < 5; i++) fake.failNext("/rest/v1/visits", { status: 503 }); // postgrest-js retries GETs on 503
    await unavailable(await GET());
  });

  it("a timeout gives 503", async () => {
    const { fake, db } = await client("admin");
    current = db;
    for (let i = 0; i < 5; i++) fake.failNext("/rest/v1/employee_today_v", { timeout: true }); // and on network errors
    await unavailable(await GET());
  });

  it("the failure log carries a code, not the error text", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { fake, db } = await client("admin");
    current = db;
    fake.failNext("/rest/v1/employee_today_v", { status: 500 });
    await GET();
    const text = [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join("");
    expect(text).toContain("query_failed");
    expect(text).not.toContain("injected failure");
  });
});

// ---- Polling loop -------------------------------------------------------------------------------------------

const row = (o: Partial<LiveRow> & { id: string }): LiveRow => ({
  name: `Officer ${o.id}`,
  lat: null,
  lng: null,
  last_seen: null,
  status: "working",
  visits: 0,
  orders: 0,
  location_off_since: null,
  order_value: 0,
  ...o,
});

type Doc = EventTarget & { hidden: boolean };
let doc: Doc;
let inflight = 0;
let maxInflight = 0;
let responder: () => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

const ok = (rows: LiveRow[]) => async () => new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });

function mount(initial: LiveRow[] | null) {
  hook.capture = true;
  hook.effects = [];
  hook.setters = [];
  LiveMap({ initial });
  hook.capture = false;
  const [, setRows, setError] = hook.setters as ReturnType<typeof vi.fn>[]; // ready, rows, error
  const cleanup = hook.effects[0]!(); // the polling effect only; the Leaflet effects are not run
  return { setRows: setRows!, setError: setError!, unmount: () => (cleanup as () => void)() };
}
const show = () => {
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
};
const hide = () => {
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
};
const calls = () => fetchMock.mock.calls.length;

describe("LiveMap polling (fake timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", doc);
    inflight = 0;
    maxInflight = 0;
    responder = ok([]);
    fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("/api/live");
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      try {
        return await responder();
      } finally {
        inflight -= 1;
      }
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  it("with a first snapshot: no request until 20 s, then one per 20 s", async () => {
    mount([row({ id: "a" })]);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(calls()).toBe(3);
  });

  it("without a first snapshot (null): polls at once", async () => {
    mount(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
  });

  it("pauses while hidden: no request in 5 minutes, and no timer left running", async () => {
    mount([]);
    hide();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes on visible with exactly one request, then the normal 20 s cadence", async () => {
    mount([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls()).toBe(1);
    hide();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls()).toBe(1);
    show();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toBe(3);
  });

  it("a visibilitychange while already visible does not add requests beyond one at a time", async () => {
    let release!: () => void;
    responder = () => new Promise<Response>((r) => (release = () => r(new Response("[]", { status: 200 }))));
    mount([]);
    await vi.advanceTimersByTimeAsync(20_000);
    for (let i = 0; i < 5; i++) show(); // e.g. focus churn while a request is pending
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    expect(maxInflight).toBe(1);
    release();
  });

  it("rapid tab flips do not burst: 5 hide/show cycles within 5 s issue at most 2 requests", async () => {
    mount([]);
    for (let i = 0; i < 5; i++) {
      hide();
      await vi.advanceTimersByTimeAsync(500);
      show();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(calls()).toBeLessThanOrEqual(2);
  });

  it("a slow request never overlaps with the next one", async () => {
    let release!: () => void;
    responder = () => new Promise<Response>((r) => (release = () => r(new Response("[]", { status: 200 }))));
    mount([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(180_000); // nine missed ticks
    expect(calls()).toBe(1);
    hide();
    show(); // resume while pending: still one in flight
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    responder = ok([]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls()).toBe(2);
    expect(maxInflight).toBe(1);
  });

  for (const [label, make] of [
    ["429", async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "30" } })],
    ["503", async () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })],
    ["network error", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 200 with a broken body", async () => new Response("<html>", { status: 200 })],
  ] as const) {
    it(`${label}: shows the error, keeps the last rows, retries and recovers`, async () => {
      const { setRows, setError } = mount([row({ id: "a" })]);
      responder = make;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(setError).toHaveBeenLastCalledWith(true);
      expect(setRows).not.toHaveBeenCalled();
      const fresh = [row({ id: "b", visits: 2 })];
      responder = ok(fresh);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls()).toBe(2);
      expect(setError).toHaveBeenLastCalledWith(false);
      expect(setRows).toHaveBeenLastCalledWith(fresh);
    });
  }

  it("unmount stops polling: no timers, no listener, no state updates from a late response", async () => {
    let release!: () => void;
    responder = () => new Promise<Response>((r) => (release = () => r(new Response("[]", { status: 200 }))));
    const { setRows, setError, unmount } = mount([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls()).toBe(1);
    unmount();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    show();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls()).toBe(1);
    expect(setRows).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });

  it("unmount before the first tick leaves nothing scheduled", async () => {
    const { unmount } = mount([]);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls()).toBe(0);
  });

  it("requests are no-store and same-origin", async () => {
    mount(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ cache: "no-store" });
  });
});

// ---- Server-rendered markup ---------------------------------------------------------------------------------

const html = (initial: LiveRow[] | null) => renderToStaticMarkup(createElement(LiveMap, { initial }));
const kpiText = (markup: string, label: string) => new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>([^<]*)</dd>`).exec(markup)?.[1];
const EMPTY = "No employee has shared a location today.";

describe("LiveMap markup", () => {
  it("0 officers: empty state, zero KPIs, no loading text", () => {
    const m = html([]);
    expect(m).toContain(EMPTY);
    expect(m).not.toContain("Loading.");
    for (const l of ["Checked in", "Working", "Visits today", "Orders today", "Location off"]) expect(kpiText(m, l)).toBe("0");
    expect(kpiText(m, "Value today")).toBe(formatInr(0));
  });

  it("officers but none with a location: empty state and every officer listed", () => {
    const m = html([row({ id: "a", name: "Asha" }), row({ id: "b", name: "Bala", status: "not_checked_in" })]);
    expect(m).toContain(EMPTY);
    expect(m.match(/<li>/g)).toHaveLength(2);
  });

  it("null island, out-of-range and non-finite coordinates count as no location", () => {
    const m = html([
      row({ id: "a", lat: 0, lng: 0 }),
      row({ id: "b", lat: 95, lng: 78 }),
      row({ id: "c", lat: 13, lng: 200 }),
      row({ id: "d", lat: Number.NaN, lng: Number.NaN }),
      row({ id: "e", lat: Number.POSITIVE_INFINITY, lng: 78 }),
    ]);
    expect(m).toContain(EMPTY);
  });

  it("null initial: loading text and the unavailable banner", () => {
    const m = html(null);
    expect(m).toContain("Loading.");
    expect(m).toContain("Live data is unavailable. Retrying.");
  });

  it("HTML and script in names stay text, including the initials", () => {
    const m = html([
      row({ id: "a", name: '<img src=x onerror="window.__xss=1">', lat: 13, lng: 80 }),
      row({ id: "b", name: "<script>window.__xss=2</script>", status: "<b>odd</b>" }),
    ]);
    expect(m).not.toMatch(/<img|<script|<b>/i);
    expect(m).toContain("&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;");
    expect(m).toContain("&lt;S"); // initials of the img name
    expect(m).toContain("&lt;b&gt;odd&lt;/b&gt;"); // an unknown status is shown as text
  });

  it("no style attribute in the server markup", () => {
    const m = html([row({ id: "a", lat: 13, lng: 80, location_off_since: "2026-12-03T05:00:00Z" }), row({ id: "b" })]);
    expect(m).not.toMatch(/\sstyle=/i);
  });

  it("location_off_since set: the Location off badge and KPI", () => {
    const m = html([
      row({ id: "a", name: "Off One", lat: 13, lng: 80, location_off_since: "2026-12-03T05:00:00Z" }),
      row({ id: "b", name: "Off Two", location_off_since: "2026-12-03T05:10:00Z" }),
      row({ id: "c", name: "On" }),
    ]);
    expect(kpiText(m, "Location off")).toBe("2");
    expect(m.match(/>Location off<\/span>/g)).toHaveLength(2);
  });

  it("a last_seen in the future renders a time, not NaN or Invalid", () => {
    const m = html([row({ id: "a", lat: 13, lng: 80, last_seen: new Date(Date.now() + 3_600_000).toISOString() })]);
    expect(m).toMatch(/Last seen \d{2}:\d{2} IST/);
    expect(m).not.toMatch(/NaN|Invalid/);
  });

  it("200 officers and duplicate names all render", () => {
    const rows = Array.from({ length: 200 }, (_, i) => row({ id: `id-${i}`, name: i < 2 ? "Same Name" : `Officer ${i}`, lat: 10 + i / 100, lng: 78 }));
    const m = html(rows);
    expect(m.match(/<li>/g)).toHaveLength(200);
    expect(m.match(/>Same Name</g)).toHaveLength(2);
    expect(m).not.toContain(EMPTY);
  });

  it("KPIs equal the sums (en-IN, paise rounded) and follow a poll that changes the data", async () => {
    const day1 = [
      row({ id: "a", status: "working", visits: 4, orders: 2, order_value: 100000.5 }),
      row({ id: "b", status: "checked_in", visits: 1, orders: 0, order_value: 0 }),
      row({ id: "c", status: "finished", visits: 6, orders: 3, order_value: 1134567.25, location_off_since: "2026-12-03T05:00:00Z" }),
      row({ id: "d", status: "not_checked_in" }),
    ];
    const m = html(day1);
    expect(kpiText(m, "Checked in")).toBe("3");
    expect(kpiText(m, "Working")).toBe("1");
    expect(kpiText(m, "Visits today")).toBe("11");
    expect(kpiText(m, "Orders today")).toBe("5");
    expect(kpiText(m, "Value today")).toBe(formatInr(1234567.75));
    expect(kpiText(m, "Value today")!.replace(/\s/g, "")).toBe("₹12,34,567.75");
    expect(kpiText(m, "Location off")).toBe("1");

    // A poll returns different data: the rows handed to setRows produce matching KPIs.
    vi.useFakeTimers();
    doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", doc);
    const day2 = [row({ id: "a", status: "working", visits: 9, orders: 4, order_value: 1500 }), row({ id: "e", status: "working", visits: 1, orders: 1, order_value: 0.5 })];
    fetchMock = vi.fn(ok(day2));
    vi.stubGlobal("fetch", fetchMock);
    const { setRows } = mount(day1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(setRows).toHaveBeenLastCalledWith(day2);
    vi.unstubAllGlobals();
    const m2 = html(setRows.mock.lastCall![0] as LiveRow[]);
    expect(kpiText(m2, "Checked in")).toBe("2");
    expect(kpiText(m2, "Working")).toBe("2");
    expect(kpiText(m2, "Visits today")).toBe("10");
    expect(kpiText(m2, "Orders today")).toBe("5");
    expect(kpiText(m2, "Value today")).toBe(formatInr(1500.5));
    expect(kpiText(m2, "Location off")).toBe("0");
  });
});
