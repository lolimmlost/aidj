import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GlassCover } from '@/components/glass/rows';
import { cn } from '@/lib/utils';
import { barTime } from '@/lib/dj-lab/analysis';
import type { LabSong } from '@/lib/dj-lab/crate';
import type { EngineSnapshot, LabEngine } from '@/lib/dj-lab/engine';
import { TakeLine, useKnownPair } from './KnownExits';
import { fmtTime } from './useLab';

/** timeline scale: px per second of track time (pinch or −/+ to zoom) */
const DEFAULT_PPS = 3.2;
const MIN_PPS = 1;
const MAX_PPS = 12;
const clampPps = (v: number) => Math.min(MAX_PPS, Math.max(MIN_PPS, v));
/** songs after the next one that get a lane; a whole replayed set would fill the screen */
const AHEAD_SHOWN = 6;
/** queued songs aren't planned yet: assume this much overlap per handover */
const QUEUE_BLEND_SEC = 30;

/** The playing song, the next one where it comes in, and what follows (your queue, a replay), on every screen. */
export function LabTimeline({ engine, snap }: { engine: LabEngine; snap: EngineSnapshot }) {
  const { now, next } = snap;
  const nowSongId = now?.song.id;
  const knownPair = useKnownPair(nowSongId, next?.song.id);
  const laneHeadRef = useRef<HTMLDivElement>(null);
  const tlScrollRef = useRef<HTMLDivElement>(null);
  const [pps, setPps] = useState(DEFAULT_PPS);
  const ppsRef = useRef(DEFAULT_PPS);
  useEffect(() => {
    ppsRef.current = pps;
  }, [pps]);
  // The strip follows the playhead until you scroll or pinch it; then it stays
  // where you put it until you tap NOW (or the next song starts).
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  // a new song playing: back to following the playhead
  useEffect(() => {
    setFollow(true);
  }, [nowSongId]);
  // the last scrollLeft the follow loop set: any other scroll position came from you
  const autoScrollAt = useRef<number | null>(null);
  // a zoom keeps one moment in place (under your fingers, or mid-view for −/+):
  // the scroll offset that does that is applied once the strip has its new width
  const pendingScroll = useRef<number | null>(null);
  useLayoutEffect(() => {
    const sc = tlScrollRef.current;
    if (sc && pendingScroll.current !== null) {
      sc.scrollLeft = Math.max(0, pendingScroll.current);
      autoScrollAt.current = null;
    }
    pendingScroll.current = null;
  }, [pps]);
  const plan0 = next?.plan;
  // Scrollable timeline in track-A seconds: A whole, B from where it comes in to
  // its end, then queued songs and a replay's (not planned yet: dashed, assumed overlap).
  const timeline = useMemo(() => {
    if (!now) return null;
    const A = now.analysis;
    type Row = { key: string; song: LabSong; start: number; end: number; kind: 'now' | 'next' | 'queued' | 'replay' };
    const rows: Row[] = [];
    const aEnd = plan0 ? barTime(A, plan0.endA) : A.duration;
    rows.push({ key: 'A', song: now.song, start: 0, end: aEnd, kind: 'now' });
    let cursor = aEnd;
    let marks: { blend?: [number, number]; kill?: [number, number]; drop?: number } = {};
    if (next) {
      const mixStart = plan0 ? barTime(A, plan0.entryA) : Math.max(0, A.duration - 30);
      const cue = plan0 && next.analysis ? barTime(next.analysis, plan0.cueB) : 0;
      const len = (next.analysis?.duration ?? next.song.duration) - cue;
      rows.push({ key: 'B', song: next.song, start: mixStart, end: mixStart + Math.max(20, len), kind: 'next' });
      cursor = mixStart + Math.max(20, len);
      if (plan0) {
        marks = {
          blend: [mixStart, aEnd],
          kill: plan0.bass === 'swap' && plan0.kill > 0 ? [barTime(A, plan0.entryA + plan0.S - plan0.kill), barTime(A, plan0.entryA + plan0.S)] : undefined,
          drop: barTime(A, plan0.entryA + plan0.S),
        };
      }
    }
    const queued = snap.queue.slice(0, 4).map((song) => ({ song, kind: 'queued' as const }));
    const replayed = engine.replayAhead().map((song) => ({ song, kind: 'replay' as const }));
    const ahead = [...queued, ...replayed].slice(0, AHEAD_SHOWN);
    for (const { song, kind } of ahead) {
      const start = Math.max(0, cursor - QUEUE_BLEND_SEC);
      rows.push({ key: `${kind}-${song.id}`, song, start, end: start + song.duration, kind });
      cursor = start + song.duration;
    }
    return { rows, marks, total: cursor + 10, more: snap.queue.length + replayed.length - ahead.length };
    // replayAhead reads the whole snapshot
  }, [now, next, plan0, snap, engine]);
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const p = engine.position('now');
      if (p !== null) {
        if (laneHeadRef.current) laneHeadRef.current.style.left = `${p * ppsRef.current}px`;
        // follow the playhead (30 % in from the left) unless you've taken over
        const sc = tlScrollRef.current;
        if (sc && followRef.current) {
          const max = Math.max(0, sc.scrollWidth - sc.clientWidth);
          const want = Math.min(max, Math.max(0, p * ppsRef.current - sc.clientWidth * 0.3));
          if (Math.abs(sc.scrollLeft - want) > 1) {
            sc.scrollLeft = want;
            autoScrollAt.current = sc.scrollLeft;
          }
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [engine]);

  const hasTimeline = !!(next && timeline);
  useEffect(() => {
    const sc = tlScrollRef.current;
    if (!sc || !hasTimeline) return;
    let pinch: { d0: number; pps0: number; anchorSec: number } | null = null;
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const focal = (t: TouchList) => (t[0].clientX + t[1].clientX) / 2 - sc.getBoundingClientRect().left;
    const takeOver = () => {
      if (followRef.current) {
        followRef.current = false;
        setFollow(false);
      }
    };
    const onScroll = () => {
      // ignore the scrolls the follow loop and zoom make
      if (autoScrollAt.current !== null && Math.abs(sc.scrollLeft - autoScrollAt.current) <= 2) return;
      if (pendingScroll.current !== null) return;
      if (followRef.current) takeOver();
    };
    // double tap: 2× around the tap (back to the default zoom when fully zoomed in)
    let tap: { x: number; y: number; moved: boolean } | null = null;
    let lastTap: { x: number; at: number } | null = null;
    const zoomAt = (x: number, nextPps: number) => {
      // at its limit already: nothing would come to clear the scroll this asks for
      if (nextPps === ppsRef.current) return;
      takeOver();
      pendingScroll.current = ((sc.scrollLeft + x) / ppsRef.current) * nextPps - x;
      ppsRef.current = nextPps;
      setPps(nextPps);
    };
    const onStart = (e: TouchEvent) => {
      tap = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, moved: false } : null;
      if (e.touches.length === 2) {
        takeOver();
        pinch = { d0: dist(e.touches), pps0: ppsRef.current, anchorSec: (sc.scrollLeft + focal(e.touches)) / ppsRef.current };
      }
    };
    const onMove = (e: TouchEvent) => {
      if (tap && e.touches.length === 1 && Math.hypot(e.touches[0].clientX - tap.x, e.touches[0].clientY - tap.y) > 10) tap.moved = true;
      if (e.touches.length !== 2 || !pinch) return;
      e.preventDefault(); // no native scroll or page zoom while pinching the strip
      const nextPps = clampPps(pinch.pps0 * (dist(e.touches) / pinch.d0));
      ppsRef.current = nextPps;
      // the moment you pinched on stays under your fingers' midpoint (which can also pan)
      pendingScroll.current = pinch.anchorSec * nextPps - focal(e.touches);
      setPps(nextPps);
    };
    const onEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = null;
      if (e.type !== 'touchend' || !tap || tap.moved || e.touches.length) {
        tap = null;
        return;
      }
      const x = tap.x - sc.getBoundingClientRect().left;
      const t = Date.now();
      if (lastTap && t - lastTap.at < 320 && Math.abs(tap.x - lastTap.x) < 40) {
        e.preventDefault();
        zoomAt(x, ppsRef.current >= MAX_PPS - 0.01 ? DEFAULT_PPS : clampPps(ppsRef.current * 2));
        lastTap = null;
      } else lastTap = { x: tap.x, at: t };
      tap = null;
    };
    // also a pinch on a trackpad, which comes as this
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomAt(e.clientX - sc.getBoundingClientRect().left, clampPps(ppsRef.current * Math.exp(-e.deltaY * 0.004)));
    };
    sc.addEventListener('wheel', onWheel, { passive: false });
    sc.addEventListener('scroll', onScroll, { passive: true });
    sc.addEventListener('touchstart', onStart, { passive: true });
    sc.addEventListener('touchmove', onMove, { passive: false });
    sc.addEventListener('touchend', onEnd, { passive: false });
    sc.addEventListener('touchcancel', onEnd);
    return () => {
      sc.removeEventListener('wheel', onWheel);
      sc.removeEventListener('scroll', onScroll);
      sc.removeEventListener('touchstart', onStart);
      sc.removeEventListener('touchmove', onMove);
      sc.removeEventListener('touchend', onEnd);
      sc.removeEventListener('touchcancel', onEnd);
    };
  }, [hasTimeline]);

  if (!now) return null;
  const plan = next?.plan;
  const pos = engine.position('now') ?? 0;
  const zoomBy = (f: number) => {
    const sc = tlScrollRef.current;
    const nextPps = clampPps(ppsRef.current * f);
    // following: the loop re-centres on the playhead; otherwise keep mid-view in place
    if (sc && !followRef.current) pendingScroll.current = ((sc.scrollLeft + sc.clientWidth / 2) / ppsRef.current) * nextPps - sc.clientWidth / 2;
    ppsRef.current = nextPps;
    setPps(nextPps);
  };

  return (
    <section className="glass-surface space-y-2.5 rounded-[20px] p-3" aria-label="Next transition">
      {next && timeline ? (
        <>
          <div className="flex items-center justify-between">
            <span className="font-mono text-[9px] tracking-[0.12em] text-muted-foreground">
              <span className="md:hidden">PINCH · DOUBLE-TAP · −/+</span>
              <span className="hidden md:inline">PINCH · CTRL + WHEEL · −/+</span>
            </span>
            <span className="flex items-center gap-1">
              {!follow && (
                <button
                  type="button"
                  onClick={() => setFollow(true)}
                  className="glass-flat flex h-7 items-center gap-1 rounded-full px-2.5 font-mono text-[10px] font-bold tracking-[0.08em]"
                  aria-label="Follow the playhead again"
                >
                  <span aria-hidden className="size-1.5 rounded-full bg-foreground" /> NOW
                </button>
              )}
              <button type="button" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.5)} disabled={pps <= MIN_PPS} className="glass-flat grid size-7 place-items-center rounded-full font-mono text-sm disabled:opacity-40">−</button>
              <button type="button" aria-label="Zoom in" onClick={() => zoomBy(1.5)} disabled={pps >= MAX_PPS} className="glass-flat grid size-7 place-items-center rounded-full font-mono text-sm disabled:opacity-40">+</button>
            </span>
          </div>
          <div
            ref={tlScrollRef}
            className="-mx-3 touch-pan-x touch-pan-y overflow-x-auto px-3 max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden md:[scrollbar-width:thin]"
            aria-label="Timeline: the playing track, the next one, anything queued and a replay's songs. Scroll to see all of it."
          >
            <div className="relative" style={{ width: timeline.total * pps, height: 16 + timeline.rows.length * 40 }}>
              {Array.from({ length: Math.floor(timeline.total / 30) + 1 }, (_, i) => (
                <span
                  key={`t${i}`}
                  aria-hidden
                  className="absolute top-0 font-mono text-[9px] text-muted-foreground/80"
                  style={{ left: i * 30 * pps }}
                >
                  <span className="absolute left-0 top-3 h-1.5 w-px bg-foreground/25" />
                  {i % 2 === 0 ? fmtTime(i * 30) : ''}
                </span>
              ))}
              {timeline.marks.blend && (
                <div
                  aria-hidden
                  className="absolute bottom-0 top-4 rounded-md bg-[repeating-linear-gradient(135deg,color-mix(in_oklch,var(--foreground)_8%,transparent)_0_6px,transparent_6px_12px)]"
                  style={{ left: timeline.marks.blend[0] * pps, width: Math.max(0, timeline.marks.blend[1] - timeline.marks.blend[0]) * pps }}
                />
              )}
              {timeline.rows.map((r, i) => (
                <div
                  key={r.key}
                  className={cn(
                    // overflow-clip, not hidden: hidden would make the lane a scroll container and stop the sticky label
                    'absolute flex h-8 items-center overflow-clip rounded-[9px] border',
                    r.kind === 'now' && 'border-primary/45 bg-primary/15',
                    r.kind === 'next' && 'border-success/50 bg-success/15',
                    r.kind === 'queued' && 'border-dashed border-foreground/25 bg-foreground/5',
                    r.kind === 'replay' && 'border-dashed border-primary/35 bg-primary/5',
                  )}
                  style={{ top: 16 + i * 40, left: r.start * pps, width: Math.max(24, (r.end - r.start) * pps) }}
                >
                  {/* stays at the strip's left edge while the lane scrolls past */}
                  <span className="sticky left-0 flex min-w-0 max-w-full items-center gap-1.5 px-1">
                    <GlassCover albumId={r.song.albumId} className="size-6 rounded-md" />
                    <span className="truncate text-[11px] font-semibold">
                      {{ now: 'A', next: 'B', queued: 'Q', replay: 'R' }[r.kind]} · {r.song.title}
                    </span>
                  </span>
                </div>
              ))}
              {timeline.marks.kill && (
                <div
                  aria-hidden
                  title="Bass cut"
                  className="absolute top-4 h-8 rounded bg-destructive/35"
                  style={{ left: timeline.marks.kill[0] * pps, width: Math.max(3, (timeline.marks.kill[1] - timeline.marks.kill[0]) * pps) }}
                />
              )}
              {timeline.marks.drop !== undefined && (
                <div aria-hidden className="absolute bottom-0 top-3 w-px border-l border-dashed border-foreground/60" style={{ left: timeline.marks.drop * pps }}>
                  <span className="absolute -top-0.5 left-1 font-mono text-[8px] text-foreground/80">DROP</span>
                </div>
              )}
              <div ref={laneHeadRef} aria-hidden className="absolute bottom-0 top-3 w-0.5 bg-foreground shadow-[0_0_8px_var(--foreground)]" style={{ left: pos * pps }} />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* the timeline shows as soon as a song is locked; its plan arrives once it has loaded */}
            {plan ? (
              <span className="rounded-lg border border-foreground/15 px-2 py-1 font-mono text-[10px] text-foreground/80">
                {plan.mode === 'dropchain' ? 'DROP-CHAIN' : 'CLASSIC'} · {plan.N} BARS · BASS {plan.bass.toUpperCase()}
                {plan.jump ? ` · JUMP → ${Math.round(plan.jump.toBpm)}` : ''}
              </span>
            ) : (
              <span className="font-mono text-[10px] text-muted-foreground">PREPARING {next.song.title.toUpperCase()}…</span>
            )}
            <TakeLine row={knownPair} plan={plan ?? undefined} />
            <span className="font-mono text-[10px] tracking-[0.1em] text-success">{next.state.toUpperCase()}</span>
            {timeline.more > 0 && <span className="font-mono text-[10px] text-muted-foreground">+{timeline.more} MORE</span>}
          </div>
        </>
      ) : (
        <p className="py-2 text-sm text-muted-foreground">
          {next?.state === 'loading' ? `Preparing ${next.song.title}…` : next?.state === 'failed' ? `Can’t lock ${next.song.title}: pick another below.` : 'Nothing locked next: pick a card below.'}
        </p>
      )}
    </section>
  );
}
