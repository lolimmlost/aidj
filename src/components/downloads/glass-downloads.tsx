import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { cn } from '@/lib/utils';

/**
 * Glass pieces for the Downloads pages (hub, YouTube / MeTube, status, history): frosted cards,
 * pill links, list rows with a trailing action, a progress bar and a status banner. Same family
 * as Settings and the library pages (docs/design/glass-ui-recipe.md).
 */

export function GlassCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('glass-surface rounded-[20px] p-4', className)}>{children}</div>;
}

/** Section heading flush with the content, 17 px, optional right-hand count or action. */
export function DlSection({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('space-y-2', className)}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-display text-[17px] font-bold">{title}</h2>
        {aside != null && <span className="text-[13px] text-muted-foreground">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

const pillClass =
  'glass-flat inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold text-foreground transition-colors hover:bg-foreground/10 [-webkit-tap-highlight-color:transparent]';

/** A frosted pill that links to another Downloads page. */
export function PillLink({ to, children, count }: { to: string; children: ReactNode; count?: number }) {
  return (
    <Link to={to} className={pillClass}>
      {children}
      {count ? <span className="grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1.5 text-[11px] font-bold text-primary-foreground">{count}</span> : null}
    </Link>
  );
}

/** One list row: a leading cover or icon, two lines, and a trailing action. Optional progress bar. */
export function DlRow({
  lead,
  title,
  sub,
  trailing,
  progress,
}: {
  lead: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  trailing?: ReactNode;
  /** 0–100: a thin bar under the text. */
  progress?: number;
}) {
  return (
    <div className="flex min-h-[60px] items-center gap-3 py-1.5">
      <div className="shrink-0">{lead}</div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold">{title}</p>
        {sub != null && <div className="truncate text-[13px] text-muted-foreground">{sub}</div>}
        {progress != null && (
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-foreground/10">
            <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
          </div>
        )}
      </div>
      {trailing != null && <div className="shrink-0">{trailing}</div>}
    </div>
  );
}

/** A 48 px rounded square holding an icon, for rows without a cover. */
export function RowIcon({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('glass-flat grid size-12 place-items-center rounded-xl text-muted-foreground', className)}>{children}</div>;
}

/** Rows inside one card, split by hairlines. */
export function RowList({ children }: { children: ReactNode }) {
  return <GlassCard className="divide-y divide-foreground/[0.07] py-1">{children}</GlassCard>;
}

const tones = {
  good: 'border-success/30 bg-success/10 text-success',
  warn: 'border-warning/30 bg-warning/10 text-warning',
  bad: 'border-destructive/30 bg-destructive/10 text-destructive',
  info: 'border-primary/25 bg-primary/10 text-primary',
};

/** A one-line status strip (connected, unreachable, a hint). */
export function Banner({ tone, icon, children, action }: { tone: keyof typeof tones; icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={cn('flex items-center gap-3 rounded-2xl border px-4 py-3 text-sm font-medium', tones[tone])}>
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

/** Empty state: an icon, a line and a hint, centred in a card. */
export function EmptyCard({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <GlassCard className="flex flex-col items-center px-6 py-10 text-center">
      <div className="mb-3 text-muted-foreground/60">{icon}</div>
      <p className="font-display text-[17px] font-bold">{title}</p>
      {children ? <p className="mt-1 max-w-sm text-sm text-muted-foreground">{children}</p> : null}
    </GlassCard>
  );
}

/** Small round action buttons and pills for row trailers. */
export const rowButton =
  'inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-bold text-primary-foreground transition-opacity disabled:opacity-50 [-webkit-tap-highlight-color:transparent]';
export const rowIconButton =
  'grid size-11 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground disabled:opacity-50 [-webkit-tap-highlight-color:transparent]';
