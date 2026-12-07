import { useEffect, useMemo, useRef } from 'react';
import { AlertTriangle, Loader2, Lock, Repeat, Waves } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { EngineSnapshot, LabEngine } from '@/lib/dj-lab/engine';
import { clock, kindLabel, timelineFromSnap, type Timeline, type TimelineItem } from '@/lib/dj-lab/timeline';
import { useTicker } from './useLab';

const EASE = 'ease-[cubic-bezier(0.22,0.8,0.2,1)]';
/** a song's width follows how long it plays, within bounds a phone can read */
const widthOf = (sec: number) => Math.round(Math.min(300, Math.max(132, sec * 0.55)));

/** The live set as a timeline, following the playhead. */
export function SetTimeline({ engine, snap, className }: { engine: LabEngine; snap: EngineSnapshot; className?: string }) {
  // it reads the engine's clocks on every tick: React Compiler would cache those calls on `engine`
  'use no memo';
  useTicker(snap.status === 'playing', 500);
  const timeline = useMemo(() => timelineFromSnap(snap), [snap]);
  const dur = snap.now?.analysis?.duration ?? 0;
  const pos = engine.position('now');
  const progress = dur > 0 && pos !== null ? pos / dur : 0;
  const elapsed = engine.setSeconds();
  return <TimelineStrip timeline={timeline} progress={progress} elapsed={elapsed} className={className} />;
}

/** A timeline strip: songs sized by how long they play, joined by how each one comes in. */
export function TimelineStrip({
  timeline,
  progress = 0,
  elapsed = null,
  title = 'Set timeline',
  className,
}: {
  timeline: Timeline;
  progress?: number;
  /** seconds since the set started, when it's playing */
  elapsed?: number | null;
  title?: string;
  className?: string;
}) {
  const scroller = useRef<HTMLOListElement>(null);
  const nowRef = useRef<HTMLLIElement>(null);
  const nowKey = timeline.items.find((i) => i.state === 'now')?.key;

  // keep the playing song in view as the set moves on
  useEffect(() => {
    const box = scroller.current;
    const el = nowRef.current;
    if (!box || !el) return;
    box.scrollTo({ left: el.offsetLeft - box.clientWidth / 2 + el.clientWidth / 2, behavior: 'smooth' });
  }, [nowKey]);

  if (!timeline.items.length) return null;
  const played = timeline.items.filter((i) => i.state === 'played').length;

  return (
    <section aria-label={title} className={cn('space-y-2', className)}>
      <div className="flex items-baseline gap-2">
        <h2 className="font-mono text-[10px] font-semibold tracking-[0.14em] text-muted-foreground uppercase">{title}</h2>
        <span className="ml-auto font-mono text-[10px] tracking-[0.08em] text-muted-foreground uppercase tabular-nums">
          {elapsed !== null ? `${clock(elapsed)} in` : `${timeline.items.length} tracks`}
          {played ? ` · ${played} played` : ''}
          {timeline.loop ? (timeline.lap > 1 ? ` · lap ${timeline.lap}` : ' · loops') : ''}
        </span>
      </div>
      <ol
        ref={scroller}
        className="-mx-4 flex items-stretch overflow-x-auto px-4 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {timeline.items.map((item, i) => (
          <li key={item.key} ref={item.state === 'now' ? nowRef : undefined} className="flex shrink-0 items-stretch">
            {i > 0 && <Join item={item} />}
            <Block item={item} progress={item.state === 'now' ? progress : 0} />
          </li>
        ))}
        {timeline.loop && (
          <li className="flex shrink-0 items-center pl-2 pr-4" aria-label="Then it loops back to the top">
            <span className="flex items-center gap-1.5 rounded-full border border-dashed border-primary/40 px-3 py-1.5 text-xs text-primary">
              <Repeat className="size-3.5" aria-hidden />
              and round again
            </span>
          </li>
        )}
      </ol>
    </section>
  );
}

const NEXT_STATE: Record<string, { label: string; cls: string; icon?: typeof Lock }> = {
  loading: { label: 'Loading', cls: 'text-muted-foreground', icon: Loader2 },
  locked: { label: 'Locked', cls: 'text-primary', icon: Lock },
  committed: { label: 'Locked', cls: 'text-primary', icon: Lock },
  mixing: { label: 'Mixing', cls: 'text-primary', icon: Waves },
  failed: { label: 'Skipped', cls: 'text-destructive', icon: AlertTriangle },
};

function Block({ item, progress }: { item: TimelineItem; progress: number }) {
  const st = item.nextState ? NEXT_STATE[item.nextState] : null;
  const Icon = st?.icon;
  return (
    <div
      style={{ width: widthOf(item.seconds) }}
      className={cn(
        'relative flex flex-col justify-between gap-1 overflow-hidden rounded-[14px] border px-3 py-2 transition-[opacity,border-color,background-color] duration-300',
        EASE,
        item.state === 'played' && 'border-border/50 bg-muted/20 opacity-55',
        item.state === 'now' && 'border-primary/60 bg-primary/10 shadow-[0_10px_24px_-16px] shadow-primary',
        item.state === 'next' && 'border-dashed border-primary/50 bg-background/50',
        item.state === 'upcoming' && 'border-border/70 bg-background/40',
      )}
    >
      <div className="min-w-0">
        <p className={cn('truncate text-[13px] leading-5 font-semibold', item.state === 'now' && 'text-primary')}>{item.song.title}</p>
        <p className="truncate text-xs leading-4 text-muted-foreground">{item.song.artist}</p>
      </div>
      <p className="flex items-center gap-1.5 font-mono text-[10px] tracking-[0.06em] text-muted-foreground uppercase tabular-nums">
        {item.state === 'now' ? (
          <span className="text-primary">Now</span>
        ) : st ? (
          <span className={cn('flex items-center gap-1', st.cls)}>
            {Icon && <Icon className={cn('size-3', item.nextState === 'loading' && 'animate-spin')} aria-hidden />}
            {st.label}
          </span>
        ) : item.state === 'played' ? (
          <span>Played</span>
        ) : null}
        {item.loopsBack && (
          <span className="flex items-center gap-0.5 text-primary">
            <Repeat className="size-3" aria-hidden />
            top
          </span>
        )}
        <span className="ml-auto">{clock(item.seconds)}</span>
      </p>
      {item.state === 'now' && (
        <span
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-[3px] origin-left bg-primary transition-transform duration-500 ease-linear"
          style={{ transform: `scaleX(${Math.max(0, Math.min(1, progress))})` }}
        />
      )}
    </div>
  );
}

/** Between two songs: how the second comes in. */
function Join({ item }: { item: TimelineItem }) {
  const label = kindLabel(item.inKind);
  const sr = label ? `comes in with ${label}${item.inBars ? `, ${item.inBars} bars` : ''}${item.planned ? ' (planned)' : ''}` : 'transition planned when it locks';
  return (
    <div className="flex w-14 shrink-0 flex-col items-center justify-center gap-1 px-1 text-center">
      <span className="sr-only">{sr}</span>
      <span
        aria-hidden
        className={cn(
          'h-[3px] w-full rounded-full',
          item.planned || label ? 'bg-gradient-to-r from-primary/20 via-primary to-primary/20' : 'bg-border',
        )}
      />
      <span aria-hidden className={cn('font-mono text-[9px] leading-3 tracking-[0.06em] uppercase', label ? 'text-foreground' : 'text-muted-foreground')}>
        {label ?? 'auto'}
      </span>
      {item.inBars ? (
        <span aria-hidden className="font-mono text-[9px] leading-3 text-muted-foreground tabular-nums">
          {item.inBars} bars
        </span>
      ) : null}
    </div>
  );
}
