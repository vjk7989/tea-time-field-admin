"use client";

import "leaflet/dist/leaflet.css";
import { useEffect, useRef, useState } from "react";
import type { RouteData } from "@/lib/route";

const TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const IST_MS = 330 * 60_000;
const hhmm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);

export function RouteMap({ data }: { data: RouteData }) {
  const box = useRef<HTMLDivElement>(null);
  const scrubDot = useRef<{ setLatLng: (p: [number, number]) => void } | null>(null);
  const t0 = Date.parse(data.start);
  const t1 = Date.parse(data.end);
  const [pos, setPos] = useState(t1);
  const at = data.scrub.length ? data.scrub.reduce((b, p) => (Math.abs(p.t - pos) < Math.abs(b.t - pos) ? p : b)) : null;

  useEffect(() => {
    let off: (() => void) | undefined;
    let cancelled = false;
    void import("leaflet").then((L) => {
      if (cancelled || !box.current) return;
      const map = L.map(box.current, { zoomControl: true, attributionControl: true });
      L.tileLayer(TILES, { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
      const all: [number, number][] = [];
      for (const s of data.segments) {
        L.polyline(s, { color: "#14813a", weight: 4 }).addTo(map);
        all.push(...s);
      }
      for (const g of data.gaps) {
        if (g.line.length === 2) {
          L.polyline(g.line, { color: "#a85a00", weight: 3, dashArray: "6 8" }).addTo(map);
          all.push(...g.line);
        }
      }
      if (data.checkin) {
        const p: [number, number] = [data.checkin.lat, data.checkin.lng];
        all.push(p);
        const el = document.createElement("div");
        el.className = "grid size-7 place-items-center rounded-full border-2 border-white bg-[#14813a] text-xs font-bold text-white";
        el.textContent = "C";
        L.marker(p, { icon: L.divIcon({ html: el, className: "", iconSize: [28, 28] }), title: "Check-in" })
          .bindPopup(popup(`Check-in ${hhmm(Date.parse(data.checkin.at))}`, `${data.checkin.lat.toFixed(5)}, ${data.checkin.lng.toFixed(5)}`))
          .addTo(map);
      }
      for (const v of data.visits) {
        if (v.lat == null || v.lng == null) continue;
        const p: [number, number] = [v.lat, v.lng];
        all.push(p);
        const el = document.createElement("div");
        el.className = `grid size-7 place-items-center rounded-full border-2 border-white text-xs font-bold text-white ${v.outcome === "order" ? "bg-[#14813a]" : "bg-[#a85a00]"}`;
        el.textContent = String(v.n);
        const label = `${v.n}. ${v.name}`;
        L.marker(p, { icon: L.divIcon({ html: el, className: "", iconSize: [28, 28] }), title: label })
          .bindPopup(
            popup(label, `${v.outcome === "order" ? "Order" : "Not converted"} · ${hhmm(Date.parse(v.at))} IST · ${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}`),
          )
          .addTo(map);
      }
      const dot = L.circleMarker(at ? [at.lat, at.lng] : [0, 0], { radius: 7, color: "#fff", weight: 2, fillColor: "#2563eb", fillOpacity: 1 });
      if (at) dot.addTo(map);
      scrubDot.current = dot;
      if (all.length) map.fitBounds(L.latLngBounds(all), { padding: [30, 30], maxZoom: 16 });
      else map.setView([20.5937, 78.9629], 5);
      off = () => map.remove();
    });
    return () => {
      cancelled = true;
      scrubDot.current = null;
      off?.();
    };
    // `at` only seeds the initial scrubber dot; later moves go through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    if (at) scrubDot.current?.setLatLng([at.lat, at.lng]);
  }, [at]);

  return (
    <div className="flex flex-col gap-2">
      <div
        ref={box}
        role="region"
        aria-label={`Route map for ${data.officerName}`}
        className="h-[340px] w-full overflow-hidden rounded-lg border border-border min-[1024px]:h-[560px]"
      />
      <label className="flex flex-col gap-1 text-sm text-muted-foreground">
        <span>
          Time scrubber: <strong className="text-foreground">{hhmm(pos)} IST</strong>
        </span>
        <input
          type="range"
          min={t0}
          max={Math.max(t1, t0 + 1)}
          step={60_000}
          value={pos}
          onChange={(e) => setPos(Number(e.target.value))}
          disabled={data.scrub.length === 0}
          aria-valuetext={`${hhmm(pos)} IST`}
          className="h-11 w-full accent-[#14813a]"
        />
      </label>
    </div>
  );
}

/** Popup content built with textContent, so shop names are never parsed as HTML. */
function popup(title: string, meta: string): HTMLElement {
  const root = document.createElement("div");
  const b = document.createElement("strong");
  b.textContent = title;
  const p = document.createElement("div");
  p.textContent = meta;
  root.append(b, p);
  return root;
}
