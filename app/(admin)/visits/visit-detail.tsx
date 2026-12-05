import { formatInr } from "@/lib/money";
import { istClock, KIND_LABEL, type Check, type VisitDetail } from "@/lib/visits";

const Result = ({ c }: { c: Check }) => (
  <p className={c.ok ? "text-sm text-brand-deep" : "text-sm font-semibold text-[#7a4000]"}>
    <span aria-hidden="true">{c.ok ? "✓ " : "⚠ "}</span>
    {c.text}
  </p>
);

/** Photos, voice note and visit facts. Rendered in the page and in the drawer. */
export function VisitBody({ v }: { v: VisitDetail }) {
  const facts: [string, string][] = [
    ["Time", `${istClock(v.at, true)} IST`],
    ["Officer", v.officer],
    ["Shopkeeper", v.shopkeeper],
    ["Phone", v.phone],
    ["Area", v.area],
    ["Outcome", v.outcome === "order" ? "Order" : "Not converted"],
    ["Value", v.value == null ? "—" : formatInr(v.value)],
    ["Notes", v.notes ?? v.reason ?? "—"],
    ["GPS", v.lat == null || v.lng == null ? "—" : `${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}`],
  ];
  return (
    <div className="flex flex-col gap-4">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {facts.map(([k, val]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="break-words">{val}</dd>
          </div>
        ))}
      </dl>
      <section aria-labelledby="photos-h" className="flex flex-col gap-3">
        <h2 id="photos-h" className="text-base font-semibold">
          Photos
        </h2>
        {v.photos.map((p) =>
          p.missing ? (
            <figure key={p.kind} className="rounded-md border border-dashed border-border p-3">
              <figcaption className="font-medium">{KIND_LABEL[p.kind]}</figcaption>
              <p className="text-sm text-muted-foreground">No photo for this slot</p>
            </figure>
          ) : (
            <figure key={p.kind} className="flex flex-col gap-1 rounded-md border border-border p-3">
              <figcaption className="font-medium">{KIND_LABEL[p.kind]}</figcaption>
              {p.url ? (
                // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL; next/image would proxy it
                <img src={p.url} alt={`${KIND_LABEL[p.kind]} photo`} className="h-auto w-full rounded-md bg-muted" loading="lazy" />
              ) : (
                <p className="text-sm text-muted-foreground">Photo unavailable</p>
              )}
              <p className="text-sm text-muted-foreground">
                {p.lat.toFixed(5)}, {p.lng.toFixed(5)} ±{Math.round(p.accuracy)} m · taken {istClock(p.takenAt, true)} IST
              </p>
              {p.shopCheck ? <Result c={p.shopCheck} /> : null}
              <Result c={p.pingCheck} />
            </figure>
          ),
        )}
      </section>
      <section aria-labelledby="voice-h" className="flex flex-col gap-2">
        <h2 id="voice-h" className="text-base font-semibold">
          Voice note
        </h2>
        {v.audioUrl ? <audio controls preload="none" src={v.audioUrl} className="w-full" /> : <p className="text-sm text-muted-foreground">{v.hasAudio ? "Voice note unavailable" : "No voice note recorded"}</p>}
      </section>
    </div>
  );
}
