// T3.6b edge cases: chart inputs (sizes, zeros, outliers, bad values, escaping, long names), en-IN formatting,
// conversion, no `style`, SVG naming + sr-only tables, and the page server component with a mocked Supabase
// client (range parsing, chip state, RPC errors). Only next/*, server-only and the client factory are mocked.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));

const { BarChart, LineChart, conversion, formatCount, formatInr, formatPercent, safe } = await import("@/lib/charts");
const { createSupabase } = await import("@/lib/supabase/server");
const { default: AnalyticsPage } = await import("@/app/(admin)/analytics/page");

const W = 320; // chart viewBox width
const nbsp = (s: string) => s.replace(/[\s  ]/g, "");

// vitest runs in node: a tiny parser over the static markup is enough for these checks.
const svgs = (html: string) => html.match(/<svg[\s\S]*?<\/svg>/g) ?? [];
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const numbersIn = (html: string) =>
  [...html.matchAll(/\s(?:x|y|x1|x2|y1|y2|cx|cy|width|height|points)="([^"]*)"/g)].flatMap((m) => m[1]!.split(/[\s,]+/).filter(Boolean).map(Number));
const textNodes = (svg: string) => [...svg.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((m) => m[1]!);
const tableRows = (html: string) =>
  [...(/<table[\s\S]*?<\/table>/.exec(html)?.[0] ?? "").matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((r) =>
    [...r[1]!.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[1]!),
  );

const bars = (values: unknown[], label = (i: number) => `Officer ${i}`) => values.map((v, i) => ({ label: label(i), value: v as number }));
const line = (values: unknown[]) => [{ name: "Visits", points: values.map((v, i) => ({ x: `d${i}`, y: v as number })) }];

function expectSane(html: string) {
  expect(html).not.toContain("NaN");
  expect(html).not.toContain("Infinity");
  expect(html).not.toMatch(/\sstyle=/);
  for (const n of numbersIn(html)) {
    expect(Number.isFinite(n)).toBe(true);
    expect(n).toBeGreaterThanOrEqual(0);
  }
}
function expectInsideViewBox(svg: string) {
  const vb = attr(svg, "viewBox")!.split(" ").map(Number);
  const [, , w, h] = vb as [number, number, number, number];
  for (const m of svg.matchAll(/<rect[^>]*>/g)) {
    const t = m[0];
    expect(Number(attr(t, "x")) + Number(attr(t, "width"))).toBeLessThanOrEqual(w + 0.01);
    expect(Number(attr(t, "y")) + Number(attr(t, "height"))).toBeLessThanOrEqual(h + 0.01);
  }
  for (const m of svg.matchAll(/<polyline[^>]*>/g)) {
    for (const p of attr(m[0], "points")!.split(" ").filter(Boolean)) {
      const [x, y] = p.split(",").map(Number) as [number, number];
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(w);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(h);
    }
  }
}

describe("BarChart inputs", () => {
  it.each([1, 7, 90])("%i items: one bar group per item, finite geometry inside the viewBox, a table row each", (n) => {
    const html = renderToStaticMarkup(<BarChart title="Visits" items={bars(Array.from({ length: n }, (_, i) => i + 1))} fmt={formatCount} />);
    expectSane(html);
    const svg = svgs(html)[0]!;
    expect((svg.match(/<g>/g) ?? []).length).toBe(n);
    expect(attr(svg, "viewBox")).toBe(`0 0 ${W} ${n * 34}`);
    expectInsideViewBox(svg);
    expect(tableRows(html)).toHaveLength(n + 1);
  });

  it("all zeros: every foreground bar has width 0, no division by zero", () => {
    const html = renderToStaticMarkup(<BarChart title="t" items={bars([0, 0, 0])} fmt={formatCount} />);
    expectSane(html);
    const fg = [...html.matchAll(/<rect[^>]*class="fill-primary"[^>]*>/g)].map((m) => Number(attr(m[0], "width")));
    expect(fg).toEqual([0, 0, 0]);
  });

  it("one huge outlier: it gets the full width, the rest stay tiny but finite and non-negative", () => {
    const html = renderToStaticMarkup(<BarChart title="t" items={bars([1, 1e15, 2])} fmt={formatInr} />);
    expectSane(html);
    const fg = [...html.matchAll(/<rect[^>]*class="fill-primary"[^>]*>/g)].map((m) => Number(attr(m[0], "width")));
    expect(fg[1]).toBe(W);
    expect(fg[0]).toBeGreaterThanOrEqual(0);
    expect(fg[0]).toBeLessThan(1);
    expectInsideViewBox(svgs(html)[0]!);
  });

  it("negative, NaN, null, undefined, Infinity and string values render as 0", () => {
    const html = renderToStaticMarkup(<BarChart title="t" items={bars([-5, NaN, null, undefined, Infinity, "12", 4])} fmt={formatCount} />);
    expectSane(html);
    const fg = [...html.matchAll(/<rect[^>]*class="fill-primary"[^>]*>/g)].map((m) => Number(attr(m[0], "width")));
    expect(fg.slice(0, 6)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(fg[6]).toBe(W);
    expect(tableRows(html).slice(1, 7).map((r) => r[1])).toEqual(["0", "0", "0", "0", "0", "0"]);
  });

  it("all bad values: max stays 0, no NaN width", () => {
    expectSane(renderToStaticMarkup(<BarChart title="t" items={bars([NaN, -1, null])} fmt={formatCount} />));
  });

  it("empty list: a 1-row-high viewBox, still role=img + title, empty table body", () => {
    const html = renderToStaticMarkup(<BarChart title="Nothing" items={[]} fmt={formatCount} />);
    expect(attr(svgs(html)[0]!, "viewBox")).toBe(`0 0 ${W} 34`);
    expect(html).toContain('role="img"');
    expect(tableRows(html)).toHaveLength(1);
  });

  it("HTML and non-ASCII labels are escaped in the SVG and in the table, and kept verbatim", () => {
    const evil = `<script>alert("x")</script><img src=x onerror=alert(1)> & "q" 'a'`;
    const html = renderToStaticMarkup(
      <BarChart title={`<b>T</b>`} items={[{ label: evil, value: 1 }, { label: "आशा देवी — Ñoño 🍵", value: 2 }]} fmt={formatCount} />,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;b&gt;T&lt;/b&gt;");
    expect(html.match(/आशा देवी — Ñoño 🍵/g)).toHaveLength(2); // SVG label + table cell
  });

  it("a 200-character name does not overflow the 320-unit viewBox (truncated, clipped or textLength-bound)", () => {
    const long = "Venkata Subramaniam Ramachandran ".repeat(6).trim();
    const html = renderToStaticMarkup(<BarChart title="t" items={[{ label: long, value: 1234567 }]} fmt={formatInr} />);
    const svg = svgs(html)[0]!;
    const bounded = /textLength=|clip-path=|<clipPath/.test(svg);
    const label = textNodes(svg)[0]!;
    // ~5.5 units per char at 11px; the value text takes the right-hand side of the same row.
    const fits = label.length * 5.5 <= W - formatInr(1234567).length * 5.5;
    expect(bounded || fits, `label rendered at ${label.length} chars in a ${W}-unit row`).toBe(true);
    expect(tableRows(html)[1]![0]).toBe(long); // the sr-only table keeps the full name
  });
});

describe("LineChart inputs", () => {
  it.each([1, 7, 90])("%i points: polyline with n finite points inside the viewBox, n table rows", (n) => {
    const html = renderToStaticMarkup(<LineChart title="Daily" series={line(Array.from({ length: n }, (_, i) => (i * 7) % 13))} fmt={formatCount} />);
    expectSane(html);
    const svg = svgs(html)[0]!;
    expect(attr(/<polyline[^>]*>/.exec(svg)![0], "points")!.split(" ")).toHaveLength(n);
    expectInsideViewBox(svg);
    expect(tableRows(html)).toHaveLength(n + 1);
    const ticks = textNodes(svg).slice(1);
    expect(ticks).toEqual(n === 1 ? ["d0"] : n === 7 ? ["d0", "d3", "d6"] : ["d0", "d44", "d89"]);
  });

  it("1 point sits in the horizontal centre", () => {
    const svg = svgs(renderToStaticMarkup(<LineChart title="t" series={line([5])} fmt={formatCount} />))[0]!;
    expect(attr(/<polyline[^>]*>/.exec(svg)![0], "points")).toMatch(/^160\.0,/);
  });

  it("all zeros: flat on the baseline, max label is 0", () => {
    const html = renderToStaticMarkup(<LineChart title="t" series={line([0, 0, 0, 0])} fmt={formatCount} />);
    expectSane(html);
    const ys = attr(/<polyline[^>]*>/.exec(html)![0], "points")!.split(" ").map((p) => Number(p.split(",")[1]));
    expect(new Set(ys)).toEqual(new Set([134]));
    expect(textNodes(svgs(html)[0]!)[0]).toBe("0");
  });

  it("one huge outlier tops the chart; the others hug the baseline but stay finite", () => {
    const html = renderToStaticMarkup(<LineChart title="t" series={line([1, 1e15, 2])} fmt={formatInr} />);
    expectSane(html);
    expectInsideViewBox(svgs(html)[0]!);
    const ys = attr(/<polyline[^>]*>/.exec(html)![0], "points")!.split(" ").map((p) => Number(p.split(",")[1]));
    expect(ys[1]).toBe(6);
  });

  it("negative, NaN, null and Infinity points are plotted and tabulated as 0", () => {
    const html = renderToStaticMarkup(<LineChart title="t" series={line([-3, NaN, null, Infinity, 10])} fmt={formatCount} />);
    expectSane(html);
    expect(tableRows(html).slice(1).map((r) => r[1])).toEqual(["0", "0", "0", "0", "10"]);
  });

  it("series of unequal length: the table does not print NaN/undefined for missing points", () => {
    const html = renderToStaticMarkup(
      <LineChart title="t" series={[{ name: "A", points: [{ x: "a", y: 1 }, { x: "b", y: 2 }] }, { name: "B", points: [{ x: "a", y: 3 }] }]} fmt={formatCount} />,
    );
    expectSane(html);
    expect(html).not.toContain("undefined");
    expect(tableRows(html)[2]).toEqual(["b", "2", "0"]);
  });

  it("empty series and series with no points: no NaN, still named", () => {
    for (const s of [[], [{ name: "A", points: [] }]]) {
      const html = renderToStaticMarkup(<LineChart title="Empty" series={s} fmt={formatCount} />);
      expectSane(html);
      expect(html).toContain('role="img"');
      expect(html).toContain("<title");
    }
  });

  it("escapes HTML in series names and x labels, keeps non-ASCII", () => {
    const html = renderToStaticMarkup(
      <LineChart title="t" series={[{ name: `<script>x</script>`, points: [{ x: "<img src=x>", y: 1 }, { x: "१२ दिस", y: 2 }] }]} fmt={formatCount} />,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("१२ दिस");
  });
});

describe("formatting and conversion", () => {
  it.each([
    [0, "₹0"],
    [999, "₹999"],
    [100000, "₹1,00,000"],
  ])("formatInr(%s) = %s", (n, s) => expect(nbsp(formatInr(n))).toBe(s));

  it("formatInr(12345678.90) keeps en-IN lakh/crore grouping", () => {
    expect(nbsp(formatInr(12345678.9))).toMatch(/^₹1,23,45,67(9|8\.90)$/);
  });

  it.each([
    [0, "0"],
    [999, "999"],
    [100000, "1,00,000"],
    [12345678.9, "1,23,45,678.9"],
  ])("formatCount(%s) = %s", (n, s) => expect(formatCount(n)).toBe(s));

  it("formatters treat null/undefined/NaN/negative/strings as 0", () => {
    for (const v of [null, undefined, NaN, -1, "5", Infinity]) {
      expect(nbsp(formatInr(v))).toBe("₹0");
      expect(formatCount(v)).toBe("0");
      expect(formatPercent(v)).toBe("0.0%");
    }
  });

  it.each([
    [0, "0.0%"],
    [1, "100.0%"],
    [0.3333, "33.3%"],
  ])("formatPercent(%s) = %s", (n, s) => expect(formatPercent(n)).toBe(s));

  it("conversion: 0 visits → 0, orders == visits → 1, 1/3, and bad inputs as 0", () => {
    expect(conversion(0, 0)).toBe(0);
    expect(conversion(0, 10)).toBe(0);
    expect(conversion(7, 7)).toBe(1);
    expect(conversion(1, 3)).toBeCloseTo(0.3333, 4);
    expect(conversion(null, 3)).toBe(0);
    expect(conversion(3, null)).toBe(0);
    expect(conversion(3, NaN)).toBe(0);
    expect(conversion(Infinity, 3)).toBe(0);
    expect(safe(-0)).toBe(0);
  });
});

// ---------------------------------------------------------------- page server component with a mocked client

type Rpc = { data: unknown; error: unknown };
let rpcCalls: Array<[string, unknown]> = [];
function client(rpc: Rpc | (() => Rpc)) {
  const db = {
    auth: {
      getUser: async () => ({ data: { user: { id: "u1", app_metadata: { role: "admin" } } }, error: null }),
      signOut: async () => ({ error: null }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { username: "asha", full_name: "Asha", active: true, role: "admin" }, error: null }) }),
      }),
    }),
    rpc: async (name: string, args: unknown) => {
      rpcCalls.push([name, args]);
      return typeof rpc === "function" ? rpc() : rpc;
    },
  };
  vi.mocked(createSupabase).mockResolvedValue(db as never);
}

const DATA = {
  from: "2026-11-26",
  to: "2026-12-02",
  days: 7,
  new_shops: 3,
  per_officer: [
    { officer_id: "o1", full_name: "आशा <script>alert(1)</script>", visits: 3, orders: 1, order_value: 12345678.9, conversion: 0.3333 },
    { officer_id: "o2", full_name: "Ravi", visits: 0, orders: 0, order_value: 0, conversion: 0 },
    { officer_id: "o3", full_name: "Meena", visits: 4, orders: 4, order_value: 999, conversion: 1 },
  ],
  daily: Array.from({ length: 7 }, (_, i) => ({ date: i < 5 ? `2026-11-${26 + i}` : `2026-12-0${i - 4}`, visits: i, orders: i % 2, order_value: i * 100000 })),
};

async function page(range?: unknown, rpc: Rpc | (() => Rpc) = { data: DATA, error: null }) {
  client(rpc);
  const el = await AnalyticsPage({ searchParams: Promise.resolve(range === undefined ? {} : { range: range as string }) });
  return renderToStaticMarkup(el);
}
const pressed = (html: string) =>
  [...html.matchAll(/<a [^>]*>[\s\S]*?<\/a>/g)].filter((m) => /aria-pressed="true"/.test(m[0])).map((m) => /(\d+) days/.exec(m[0])?.[1]);

beforeEach(() => {
  rpcCalls = [];
});

describe("AnalyticsPage range parameter", () => {
  it.each([
    ["7", 7],
    ["30", 30],
    ["90", 90],
  ])("range=%s → p_days %i and only that chip pressed", async (r, d) => {
    const html = await page(r);
    expect(rpcCalls).toEqual([["analytics", { p_days: d }]]);
    expect(pressed(html)).toEqual([String(d)]);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["8", "8"],
    ["abc", "abc"],
    ["-7", "-7"],
    ["0", "0"],
    ["huge", "999999999999999999999999"],
    ["1e400 (Infinity)", "1e400"],
    ["7.5", "7.5"],
  ])("range %s → 7", async (_n, r) => {
    const html = await page(r);
    expect(rpcCalls).toEqual([["analytics", { p_days: 7 }]]);
    expect(pressed(html)).toEqual(["7"]);
  });

  it.each([
    ["array ['30','90']", ["30", "90"]],
    ["array ['abc','30']", ["abc", "30"]],
    ["empty array", []],
  ])("range as %s → 7", async (_n, r) => {
    const html = await page(r);
    expect(rpcCalls).toEqual([["analytics", { p_days: 7 }]]);
    expect(pressed(html)).toEqual(["7"]);
  });

  it.each([
    ["' 30 ' (whitespace)", " 30 "],
    ["'30.0'", "30.0"],
    ["'3e1'", "3e1"],
    ["'0x1e' (hex 30)", "0x1e"],
    ["'+30'", "+30"],
  ])("non-canonical spelling %s is not accepted as 30 (falls back to 7)", async (_n, r) => {
    await page(r);
    expect(rpcCalls).toEqual([["analytics", { p_days: 7 }]]);
  });

  it("chips are <a role=button> with aria-pressed and canonical hrefs", async () => {
    const html = await page("30");
    const chips = [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(chips).toHaveLength(3);
    for (const [i, r] of [7, 30, 90].entries()) {
      expect(attr(chips[i]!, "href")).toBe(`/analytics?range=${r}`);
      expect(attr(chips[i]!, "role")).toBe("button");
      expect(attr(chips[i]!, "aria-pressed")).toBe(r === 30 ? "true" : "false");
    }
  });
});

describe("AnalyticsPage data rendering", () => {
  it("renders four named SVGs with unique title ids, no style attribute anywhere, and escapes officer names", async () => {
    const html = await page("7");
    expect(html).not.toMatch(/\sstyle=/);
    const s = svgs(html);
    expect(s).toHaveLength(4);
    const ids = s.map((x) => attr(x, "aria-labelledby"));
    expect(new Set(ids).size).toBe(4);
    for (const [i, x] of s.entries()) {
      expect(attr(x, "role")).toBe("img");
      expect(x).toContain(`<title id="${ids[i]}">`);
    }
    expect(html).not.toContain("<script>");
    expect(html).toContain("आशा &lt;script&gt;");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("undefined");
  });

  it("titles name the range", async () => {
    const html = await page("90", { data: { ...DATA, days: 90 }, error: null });
    for (const t of ["Visits by officer", "Order value by officer", "Daily visits", "Daily order value"]) expect(html).toContain(`${t}, last 90 days`);
  });

  it("sr-only tables match the data (officer visits, officer value, daily visits, daily value)", async () => {
    const html = await page("7");
    const tables = [...html.matchAll(/<table class="sr-only">[\s\S]*?<\/table>/g)].map((m) => tableRows(m[0]));
    expect(tables).toHaveLength(4);
    expect(tables[0]!.slice(1)).toEqual([["आशा &lt;script&gt;alert(1)&lt;/script&gt;", "3"], ["Ravi", "0"], ["Meena", "4"]]);
    expect(tables[1]!.slice(1).map((r) => nbsp(r[1]!))).toEqual(["₹1,23,45,678.90", "₹0", "₹999"]);
    expect(tables[2]!.slice(1).map((r) => r[1])).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(tables[2]!.slice(1).map((r) => r[0])).toEqual(["26 Nov", "27 Nov", "28 Nov", "29 Nov", "30 Nov", "1 Dec", "2 Dec"]);
    expect(tables[3]!.slice(1).map((r) => nbsp(r[1]!))).toEqual(["₹0", "₹1,00,000", "₹2,00,000", "₹3,00,000", "₹4,00,000", "₹5,00,000", "₹6,00,000"]);
  });

  it("officer summary conversion is orders/visits (0 for no visits), not the RPC's own field", async () => {
    const lying = { ...DATA, per_officer: DATA.per_officer.map((o) => ({ ...o, conversion: 0.9 })) };
    const html = await page("7", { data: lying, error: null });
    const summary = /aria-label="Officer summary"[\s\S]*<\/section>/.exec(html)![0];
    const conv = tableRows(summary).slice(1).map((r) => r[4]);
    expect(conv).toEqual(["33.3%", "0.0%", "100.0%"]);
  });

  it("stat totals: visits 21, orders 3, value ₹21,00,000, conversion 14.3%, new shops 3", async () => {
    const html = await page("7");
    const dd = [...html.matchAll(/<dd[^>]*>([\s\S]*?)<\/dd>/g)].map((m) => nbsp(m[1]!));
    expect(dd).toEqual(["21", "3", "₹21,00,000", "14.3%", "3"]);
  });

  it("negative / NaN / null numbers in the RPC rows count as 0 in stats, charts and tables", async () => {
    const bad = {
      ...DATA,
      new_shops: null,
      per_officer: [{ officer_id: "o1", full_name: "X", visits: -4, orders: null, order_value: NaN, conversion: null }],
      daily: [
        { date: "2026-12-01", visits: -1, orders: NaN, order_value: null },
        { date: "2026-12-02", visits: 2, orders: 1, order_value: 500 },
      ],
    };
    const html = await page("7", { data: bad, error: null });
    expect(html).not.toContain("NaN");
    expect(html).not.toMatch(/<(dd|td)[^>]*>-/);
    const dd = [...html.matchAll(/<dd[^>]*>([\s\S]*?)<\/dd>/g)].map((m) => nbsp(m[1]!));
    expect(dd).toEqual(["2", "1", "₹500", "50.0%", "0"]);
  });

  it("all-zero data renders charts without NaN and with 0.0% conversion", async () => {
    const zero = { ...DATA, new_shops: 0, per_officer: DATA.per_officer.map((o) => ({ ...o, visits: 0, orders: 0, order_value: 0 })), daily: DATA.daily.map((d) => ({ ...d, visits: 0, orders: 0, order_value: 0 })) };
    const html = await page("7", { data: zero, error: null });
    expect(html).not.toContain("NaN");
    expect(html).toContain("0.0%");
    expect(html).not.toContain('role="alert"');
  });

  it("empty per_officer and daily arrays: charts still render, no alert", async () => {
    const html = await page("30", { data: { ...DATA, per_officer: [], daily: [] }, error: null });
    expect(svgs(html)).toHaveLength(4);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("NaN");
  });

  it("90 daily points render a 90-point polyline", async () => {
    const daily = Array.from({ length: 90 }, (_, i) => ({ date: new Date(Date.UTC(2026, 8, 4 + i)).toISOString().slice(0, 10), visits: i, orders: 0, order_value: i }));
    const html = await page("90", { data: { ...DATA, daily }, error: null });
    const lines = [...html.matchAll(/<polyline[^>]*>/g)].map((m) => attr(m[0], "points")!.split(" ").length);
    expect(lines).toEqual([90, 90]);
  });
});

describe("AnalyticsPage errors", () => {
  it.each([
    ["not_admin", { data: null, error: { code: "P0001", message: "not_admin", details: "secret detail", hint: "h" } }],
    ["bad_input", { data: null, error: { code: "P0001", message: "bad_input", details: "p_days=8" } }],
    ["network", { data: null, error: { message: "TypeError: fetch failed at http://127.0.0.1:54321" } }],
    ["null data, no error", { data: null, error: null }],
    ["data AND error", { data: DATA, error: { code: "P0001", message: "not_admin" } }],
  ])("%s → alert, chips still there, no charts and nothing leaks", async (_n, rpc) => {
    const html = await page("30", rpc);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Analytics are unavailable");
    expect(svgs(html)).toHaveLength(0);
    expect(pressed(html)).toEqual(["30"]);
    for (const leak of ["P0001", "not_admin", "bad_input", "secret", "p_days", "fetch failed", "127.0.0.1", "Ravi", "आशा"]) expect(html).not.toContain(leak);
  });

  it("an rpc that throws propagates (error boundary) rather than rendering partial data", async () => {
    client(() => {
      throw new Error("boom");
    });
    await expect(AnalyticsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("boom");
  });

  it("a non-admin user is redirected before the RPC runs", async () => {
    const db = {
      auth: { getUser: async () => ({ data: { user: { id: "u2", app_metadata: { role: "officer" } } } }), signOut: async () => ({}) },
      rpc: vi.fn(),
    };
    vi.mocked(createSupabase).mockResolvedValue(db as never);
    await expect(AnalyticsPage({ searchParams: Promise.resolve({ range: "30" }) })).rejects.toMatchObject({ url: "/login?e=role" });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("an anonymous request is redirected to /login before the RPC runs", async () => {
    const db = { auth: { getUser: async () => ({ data: { user: null } }) }, rpc: vi.fn() };
    vi.mocked(createSupabase).mockResolvedValue(db as never);
    await expect(AnalyticsPage({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({ url: "/login" });
    expect(db.rpc).not.toHaveBeenCalled();
  });
});
