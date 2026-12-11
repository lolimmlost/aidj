/** A landing section's heading: small caps eyebrow, display title with one gradient word. */
export function SectionHead({ eyebrow, title, accent, after, sub }: { eyebrow?: string; title: string; accent: string; after?: string; sub?: string }) {
  return (
    <div className="mb-10 text-center sm:mb-14">
      {eyebrow && (
        <p className="mb-3 font-accent text-[11px] font-bold uppercase text-muted-foreground sm:text-xs" style={{ letterSpacing: '0.28em' }}>
          {eyebrow}
        </p>
      )}
      <h2 className="font-display text-3xl font-extrabold tracking-[-0.03em] sm:text-4xl lg:text-5xl">
        {title} <span className="text-gradient-brand">{accent}</span>
        {after}
      </h2>
      {sub && <p className="mt-4 text-muted-foreground">{sub}</p>}
    </div>
  );
}
