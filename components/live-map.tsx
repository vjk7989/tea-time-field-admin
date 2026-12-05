"use client";

import "leaflet/dist/leaflet.css";
import type { Map as LMap, Marker } from "leaflet";
import { useEffect, useRef, useState } from "react";
import { formatCount, formatInr } from "@/lib/charts";
import { istToday, istTime } from "@/lib/ist";
import type { LiveRow } from "@/lib/live";

const TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const POLL_MS = 20_000;
const IDLE_MS = 10 * 60_000;

type Leaflet = typeof import("leaflet");
type Positioned = LiveRow & { lat: number; lng: number };

const LABEL: Record<string, string> = { working: "Working", checked_in: "Checked in", finished: "Finished", not_checked_in: "Not checked in" };
const initials = (n: string) =>
  n
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => Array.from(w)[0]!.toUpperCase())
    .join("") || "?";
const hasPos = (r: LiveRow): r is Positioned =>
  typeof r.lat === "number" &&
  typeof r.lng === "number" &&
  Number.isFinite(r.lat) &&
  Number.isFinite(r.lng) &&
  Math.abs(r.lat) <= 90 &&
  Math.abs(r.lng) <= 180 &&
  !(Math.abs(r.lat) < 0.01 && Math.abs(r.lng) < 0.01); // not null island
const idle = (r: LiveRow, now: number) => !r.last_seen || now - Date.parse(r.last_seen) > IDLE_MS;

function kpis(rows: LiveRow[]) {
  const sum = (f: (r: LiveRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  return {
    checkedIn: rows.filter((r) => r.status !== "not_checked_in").length,
    working: rows.filter((r) => r.status === "working").length,
    visits: sum((r) => r.visits),
    orders: sum((r) => r.orders),
    value: sum((r) => r.order_value),
    off: rows.filter((r) => r.location_off_since).length,
  };
}

function seenText(r: LiveRow): string {
  if (r.status === "not_checked_in") return "Not checked in";
  if (!r.last_seen) return "No location today";
  return `Last seen ${istTime(new Date(r.last_seen))} IST`;
}

function icon(L: Leaflet, r: LiveRow, now: number) {
  const el = document.createElement("div");
  const tone = r.location_off_since ? "off bg-[#14813a] ring-4 ring-[#c62828]" : idle(r, now) ? "idle bg-[#5f6b66]" : "bg-[#14813a]";
  el.className = `grid size-8 place-items-center rounded-full border-2 border-white text-xs font-bold text-white ${tone}`;
  el.textContent = initials(r.name);
  return L.divIcon({ html: el, className: "", iconSize: [32, 32] });
}

/** Popup content built with textContent, so names are never parsed as HTML. */
function popup(r: LiveRow): HTMLElement {
  const root = document.createElement("div");
  const b = document.createElement("strong");
  b.textContent = r.name;
  const seen = document.createElement("div");
  seen.textContent = r.location_off_since ? `Location off since ${istTime(new Date(r.location_off_since))} IST` : seenText(r);
  const mismatch = document.createElement("div");
  mismatch.textContent = r.location_mismatch ? "Location mismatch: phone and browser disagree" : "";
  const tally = document.createElement("div");
  tally.textContent = `Visits ${r.visits} · Orders ${r.orders}`;
  const a = document.createElement("a");
  a.href = `/routes?${new URLSearchParams({ officer: r.id, date: istToday() }).toString().replaceAll("+", "%20")}`; // %20, not +, for spaces
  a.textContent = "View route";
  a.className = "fa-route-link block py-2 font-semibold !text-[#0f6a2f] underline";
  root.append(b, seen, ...(r.location_mismatch ? [mismatch] : []), tally, a);
  return root;
}

export function LiveMap({ initial }: { initial: LiveRow[] | null }) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{ L: Leaflet; map: LMap } | null>(null);
  const pins = useRef(new Map<string, Marker>());
  const fitted = useRef(false);
  const [ready, setReady] = useState(false);
  const [rows, setRows] = useState<LiveRow[] | null>(initial);
  const [error, setError] = useState(initial === null);

  useEffect(() => {
    let stopped = false;
    let inflight = false;
    let lastAt = Date.now(); // the page's own snapshot counts as the first fetch
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One request at a time: the next tick is scheduled only after the current one settles.
    const tick = async () => {
      if (stopped || inflight || document.hidden) return;
      inflight = true;
      lastAt = Date.now();
      try {
        const res = await fetch("/api/live", { cache: "no-store" });
        if (!res.ok) throw new Error("live");
        const data = (await res.json()) as LiveRow[];
        if (!stopped) {
          setRows(data);
          setError(false);
        }
      } catch {
        if (!stopped) setError(true);
      } finally {
        inflight = false;
        if (!stopped && !document.hidden) timer = setTimeout(() => void tick(), POLL_MS);
      }
    };
    const onVisible = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      // At most one fetch per 20 s: resume the cadence instead of fetching at once after a short hide.
      timer = setTimeout(() => void tick(), Math.max(0, POLL_MS - (Date.now() - lastAt)));
    };
    document.addEventListener("visibilitychange", onVisible);
    // The page already carries the first snapshot; poll right away only when it failed to load.
    if (initial === null) void tick();
    else timer = setTimeout(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [initial]);

  useEffect(() => {
    let cancelled = false;
    const live = pins.current;
    void import("leaflet").then((L) => {
      if (cancelled || !box.current) return;
      const map = L.map(box.current, { zoomControl: true, attributionControl: true, fadeAnimation: false }) // no popup fade: contrast is final from the first frame;
      L.tileLayer(TILES, { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
      map.attributionControl.setPrefix(false); // the Leaflet link is a colour-only link inside text; the OSM credit stays
      map.setView([13.0, 78.0], 6);
      api.current = { L, map };
      setReady(true);
    });
    return () => {
      cancelled = true;
      live.clear();
      fitted.current = false;
      api.current?.map.remove();
      api.current = null;
      setReady(false);
    };
  }, []);

  useEffect(() => {
    const a = api.current;
    if (!ready || !a || !rows) return;
    const { L, map } = a;
    const now = Date.now();
    const seen = new Set<string>();
    const pts: [number, number][] = [];
    for (const r of rows) {
      if (!hasPos(r)) continue;
      seen.add(r.id);
      const p: [number, number] = [r.lat, r.lng];
      pts.push(p);
      const pin = pins.current.get(r.id);
      if (pin) {
        pin.setLatLng(p).setIcon(icon(L, r, now)).setPopupContent(popup(r));
      } else {
        pins.current.set(r.id, L.marker(p, { icon: icon(L, r, now), title: r.name }).bindPopup(popup(r)).addTo(map));
      }
    }
    for (const [id, pin] of pins.current) {
      if (seen.has(id)) continue;
      pin.remove();
      pins.current.delete(id);
    }
    if (!fitted.current && pts.length) {
      fitted.current = true;
      map.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 12 });
    }
  }, [ready, rows]);

  const show = (r: LiveRow) => {
    const pin = pins.current.get(r.id);
    if (!pin || !api.current || !hasPos(r)) return;
    api.current.map.setView([r.lat, r.lng], 13);
    pin.openPopup();
  };

  const k = kpis(rows ?? []);
  const cards: [string, string][] = [
    ["Checked in", formatCount(k.checkedIn)],
    ["Working", formatCount(k.working)],
    ["Visits today", formatCount(k.visits)],
    ["Orders today", formatCount(k.orders)],
    ["Value today", formatInr(k.value)],
    ["Location off", formatCount(k.off)],
  ];
  const withPos = (rows ?? []).filter(hasPos).length;

  return (
    <div className="flex flex-col gap-4">
      <dl aria-label="Today" className="grid grid-cols-2 gap-3 min-[640px]:grid-cols-3 min-[1024px]:grid-cols-6">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-2xl border border-border bg-card p-3.5">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="text-2xl font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {error ? (
        <p role="status" className="rounded-md bg-[#fdf1dc] p-2 text-sm text-[#7a4000]">
          Live data is unavailable. Retrying.
        </p>
      ) : null}
      <div className="grid gap-4 min-[1024px]:grid-cols-[minmax(0,1fr)_360px]">
        <section aria-labelledby="live-h" className="flex flex-col gap-2">
          <h2 id="live-h" className="text-lg font-semibold">
            Live locations
          </h2>
          <div ref={box} role="region" aria-label="Live map of field employees" className="h-[60vh] w-full overflow-hidden rounded-2xl border border-border min-[1024px]:h-[560px]" />
          {rows && withPos === 0 ? <p className="text-sm text-muted-foreground">No employee has shared a location today.</p> : null}
        </section>
        <section aria-labelledby="team-h" className="flex flex-col gap-2">
          <h2 id="team-h" className="text-lg font-semibold">
            Field team now
          </h2>
          {rows === null ? <p className="text-muted-foreground">Loading.</p> : null}
          <ul className="flex flex-col gap-2">
            {(rows ?? []).map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => show(r)}
                  className="flex min-h-11 w-full items-center gap-3 rounded-xl border border-border bg-card p-2.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full bg-[#e5f3ea] text-sm font-bold text-[#0f6a2f]">
                    {initials(r.name)}
                  </span>
                  <span className="min-w-0 grow">
                    <strong className="block truncate">{r.name}</strong>
                    <span className="block text-sm text-muted-foreground">{seenText(r)}</span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1 text-xs font-semibold">
                    <span className="rounded-full bg-muted px-2 py-0.5 text-foreground">{LABEL[r.status] ?? r.status}</span>
                    {r.location_off_since ? <span className="rounded-full bg-[#fbe4e4] px-2 py-0.5 text-[#8f1d1d]">Location off</span> : null}
                    {r.location_mismatch ? <span className="rounded-full bg-[#fbe4e4] px-2 py-0.5 text-[#8f1d1d]">Location mismatch</span> : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
