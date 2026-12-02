import { useId } from "react";

export type BarItem = { label: string; value: number };
export type LinePoint = { x: string; y: number };
export type LineSeries = { name: string; points: LinePoint[] };

/** NaN, Infinity and negatives count as 0. */
export const safe = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** orders / visits, or 0 when there are no visits. */
export function conversion(orders: unknown, visits: unknown): number {
  const v = safe(visits);
  return v === 0 ? 0 : safe(orders) / v;
}

const INR = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const COUNT = new Intl.NumberFormat("en-IN");
export const formatInr = (n: unknown): string => INR.format(safe(n));
export const formatCount = (n: unknown): string => COUNT.format(safe(n));
export const formatPercent = (n: unknown): string => `${(safe(n) * 100).toFixed(1)}%`;

const SERIES = [
  { line: "stroke-primary", dot: "fill-primary" },
  { line: "stroke-amber", dot: "fill-amber" },
  { line: "stroke-brand-red", dot: "fill-brand-red" },
];

function Table({ caption, head, rows }: { caption: string; head: string[]; rows: string[][] }) {
  return (
    <table className="sr-only">
      <caption>{caption}</caption>
      <thead>
        <tr>
          {head.map((h) => (
            <th key={h} scope="col">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            {r.map((c, j) =>
              j === 0 ? (
                <th key={j} scope="row">
                  {c}
                </th>
              ) : (
                <td key={j}>{c}</td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const W = 320;
const MAX_LABEL = 18;
const truncate = (s: string) => (s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL)}…` : s);
const ROW = 34;

export function BarChart({ title, items, fmt }: { title: string; items: BarItem[]; fmt: (n: number) => string }) {
  const id = useId();
  const vals = items.map((i) => safe(i.value));
  const max = Math.max(...vals, 0);
  const height = Math.max(items.length, 1) * ROW;
  return (
    <figure className="m-0">
      <svg viewBox={`0 0 ${W} ${height}`} role="img" aria-labelledby={id} className="block h-auto w-full">
        <title id={id}>{title}</title>
        {items.map((it, i) => {
          const v = vals[i] ?? 0;
          const w = max > 0 ? (v / max) * W : 0;
          const y = i * ROW;
          return (
            <g key={i}>
              <text x={0} y={y + 12} className="fill-foreground text-[11px]">
                {truncate(it.label)}
              </text>
              <text x={W} y={y + 12} textAnchor="end" className="fill-muted-foreground text-[11px]">
                {fmt(v)}
              </text>
              <rect x={0} y={y + 17} width={W} height={10} rx={3} className="fill-muted" />
              <rect x={0} y={y + 17} width={w} height={10} rx={3} className="fill-primary" />
            </g>
          );
        })}
      </svg>
      <Table caption={title} head={["Label", "Value"]} rows={items.map((it, i) => [it.label, fmt(vals[i] ?? 0)])} />
    </figure>
  );
}

const H = 140;
const PAD = 6;

export function LineChart({ title, series, fmt }: { title: string; series: LineSeries[]; fmt: (n: number) => string }) {
  const id = useId();
  const max = Math.max(...series.flatMap((s) => s.points.map((p) => safe(p.y))), 0);
  const n = Math.max(...series.map((s) => s.points.length), 0);
  const px = (i: number) => (n > 1 ? PAD + (i / (n - 1)) * (W - 2 * PAD) : W / 2);
  const py = (y: number) => (max > 0 ? H - PAD - (safe(y) / max) * (H - 2 * PAD) : H - PAD);
  const xs = series[0]?.points ?? [];
  const ticks = n > 0 ? [...new Set([0, Math.floor((n - 1) / 2), n - 1])] : [];
  return (
    <figure className="m-0">
      <svg viewBox={`0 0 ${W} ${H + 18}`} role="img" aria-labelledby={id} className="block h-auto w-full">
        <title id={id}>{title}</title>
        <line x1={0} x2={W} y1={H - PAD} y2={H - PAD} className="stroke-border" strokeWidth={1} />
        <line x1={0} x2={W} y1={PAD} y2={PAD} className="stroke-border" strokeWidth={1} strokeDasharray="2 3" />
        <text x={0} y={PAD + 10} className="fill-muted-foreground text-[10px]">
          {fmt(max)}
        </text>
        {series.map((s, si) => {
          const c = SERIES[si % SERIES.length] ?? SERIES[0]!;
          const pts = s.points.map((p, i) => `${px(i).toFixed(1)},${py(p.y).toFixed(1)}`).join(" ");
          const lastPoint = s.points[s.points.length - 1];
          const last = s.points.length - 1;
          return (
            <g key={si}>
              <polyline points={pts} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className={c.line} />
              {lastPoint && <circle cx={px(last)} cy={py(lastPoint.y)} r={3} className={c.dot} />}
            </g>
          );
        })}
        {ticks.map((i) => (
          <text key={i} x={px(i)} y={H + 12} textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"} className="fill-muted-foreground text-[10px]">
            {xs[i]?.x}
          </text>
        ))}
      </svg>
      <Table caption={title} head={["Date", ...series.map((s) => s.name)]} rows={xs.map((p, i) => [p.x, ...series.map((s) => fmt(safe(s.points[i]?.y)))])} />
    </figure>
  );
}
