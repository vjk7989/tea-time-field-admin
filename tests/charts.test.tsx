import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BarChart, LineChart, conversion, formatInr, formatPercent, safe } from "@/lib/charts";

describe("helpers", () => {
  it("conversion is orders/visits, 0 without visits, NaN/negative as 0", () => {
    expect(conversion(1, 4)).toBe(0.25);
    expect(conversion(5, 0)).toBe(0);
    expect(conversion(NaN, 4)).toBe(0);
    expect(conversion(-3, 4)).toBe(0);
    expect(conversion(3, -4)).toBe(0);
    expect(safe(Infinity)).toBe(0);
    expect(formatPercent(0.255)).toBe("25.5%");
  });
  it("formats INR with en-IN grouping", () => {
    expect(formatInr(1234567).replace(/\s/g, "")).toBe("₹12,34,567");
    expect(formatInr(-5).replace(/\s/g, "")).toBe("₹0");
  });
});

describe("BarChart", () => {
  const html = renderToStaticMarkup(
    <BarChart title="Visits" items={[{ label: "Asha", value: 10 }, { label: "Ravi", value: 5 }]} fmt={String} />,
  );
  it("scales via viewBox, has a name and a table, and no style attribute", () => {
    expect(html).toContain("viewBox=");
    expect(html).toContain('role="img"');
    expect(html).toMatch(/aria-labelledby="[^"]+"/);
    expect(html).toContain("<title");
    expect(html).toContain("<table");
    expect(html).not.toMatch(/\sstyle=/);
  });
  it("sanitizes bad values and handles empty input", () => {
    const bad = renderToStaticMarkup(<BarChart title="t" items={[{ label: "a", value: NaN }, { label: "b", value: -2 }]} fmt={String} />);
    expect(bad).not.toContain("NaN");
    expect(bad).not.toMatch(/width="-/);
    expect(renderToStaticMarkup(<BarChart title="t" items={[]} fmt={String} />)).toContain("<svg");
  });
  it("escapes labels", () => {
    const x = renderToStaticMarkup(<BarChart title="t" items={[{ label: "<script>alert(1)</script>", value: 1 }]} fmt={String} />);
    expect(x).not.toContain("<script>");
    expect(x).toContain("&lt;script&gt;");
  });
});

describe("LineChart", () => {
  const pts = [{ x: "1 Dec", y: 0 }, { x: "2 Dec", y: 5 }, { x: "3 Dec", y: NaN }];
  it("renders a polyline with finite coordinates, a table and no style", () => {
    const html = renderToStaticMarkup(<LineChart title="Daily" series={[{ name: "Visits", points: pts }]} fmt={String} />);
    expect(html).toContain("<polyline");
    expect(html).not.toContain("NaN");
    expect(html).toContain("<table");
    expect(html).not.toMatch(/\sstyle=/);
  });
  it("handles empty and single-point series and escapes names", () => {
    expect(renderToStaticMarkup(<LineChart title="t" series={[]} fmt={String} />)).not.toContain("NaN");
    const one = renderToStaticMarkup(<LineChart title="t" series={[{ name: "<script>", points: [{ x: "<script>", y: 1 }] }]} fmt={String} />);
    expect(one).not.toContain("NaN");
    expect(one).not.toContain("<script>");
  });
});
