// Our own inline-SVG drawing of the Tea Time mark (from the approved mockup); not the brand logo file.
export function TeaTimeMark({ size = 28, title }: { size?: number; title?: string }) {
  const labelled = Boolean(title);
  return (
    <svg
      viewBox="0 0 48 48"
      width={size}
      height={size}
      role={labelled ? "img" : undefined}
      aria-hidden={labelled ? undefined : true}
      aria-label={labelled ? title : undefined}
    >
      <circle cx="24" cy="24" r="23" className="fill-brand" />
      <circle cx="24" cy="19" r="10" className="fill-background stroke-brand-red" strokeWidth="2.5" />
      <path d="M24 19v-6M24 19l4.5 3" className="stroke-brand-red" strokeWidth="2.5" strokeLinecap="round" fill="none" />
      <path d="M14 33h20v1.5a10 10 0 01-10 10 10 10 0 01-10-10z" className="fill-background" />
      <path d="M34 35c3 0 4.5-1.5 4.5-3.5" className="stroke-background" strokeWidth="2" fill="none" strokeLinecap="round" />
    </svg>
  );
}
