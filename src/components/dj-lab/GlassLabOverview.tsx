import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Lock, Pause, Play, SkipForward } from 'lucide-react';
import { GlassCover } from '@/components/glass/rows';
import { cn } from '@/lib/utils';
import { barTime, type TrackAnalysis } from '@/lib/dj-lab/analysis';
import { KnownExits } from './KnownExits';
import { rankCandidates, type Candidate, type LabSong } from '@/lib/dj-lab/crate';
import { labLog } from '@/lib/dj-lab/log';
import type { EngineSnapshot, LabEngine } from '@/lib/dj-lab/engine';
import { LabPads } from './LabPads';
import { LabTimeline } from './LabTimeline';
import { fmtTime, useStarredIds, useTicker } from './useLab';

type Pool = { song: LabSong; analysis: TrackAnalysis }[];

const WAVE_BARS = 64;
const PICKS = 8;
/** Per-bar loudness (dB) → WAVE_BARS heights 0..1, from the track's own analysis. */
function waveFromAnalysis(a: TrackAnalysis): number[] {
  const src = a.ef?.length ? a.ef : a.kw ?? [];
  if (!src.length) return Array.from({ length: WAVE_BARS }, () => 0.4);
  const out: number[] = [];
  for (let i = 0; i < WAVE_BARS; i++) {
    const from = Math.floor((i / WAVE_BARS) * src.length);
    const to = Math.max(from + 1, Math.floor(((i + 1) / WAVE_BARS) * src.length));
    let max = -Infinity;
    for (let j = from; j < to; j++) max = Math.max(max, src[j]);
    out.push(max);
  }
  const hi = Math.max(...out);
  const lo = Math.min(...out.filter(Number.isFinite));
  return out.map((v) => (Number.isFinite(v) && hi > lo ? 0.15 + 0.85 * ((v - lo) / (hi - lo)) : 0.15));
}

/** Tempo of each song in the set, oldest first: walk back from the set tempo, undoing jumps. */
function tempoSeries(snap: EngineSnapshot): number[] {
  const out: number[] = [];
  let bpm = snap.setBpm;
  for (let i = snap.history.length - 1; i >= 0; i--) {
    out.unshift(bpm);
    const jump = snap.history[i].plan?.jump;
    if (jump) bpm = jump.fromBpm;
  }
  return out.length ? out : [snap.setBpm];
}

function Sparkline({ values }: { values: number[] }) {
  const w = 70, h = 28;
  const lo = Math.min(...values) - 1, hi = Math.max(...values) + 1;
  const pts = values.map((v, i) => [values.length === 1 ? w : (i / (values.length - 1)) * w, h - 3 - ((v - lo) / (hi - lo)) * (h - 6)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const [lx, ly] = pts[pts.length - 1];
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" className="text-primary" />
      <circle cx={lx} cy={ly} r="2.6" className="fill-success" />
    </svg>
  );
}

/**
 * Glass UI (phones) Lab overview — canvas draft AD: live caption + BPM tracker,
 * the playing track with a waveform from its own per-bar loudness and the
 * mix-out point, the next transition as overlapping A/B lanes timed from the
 * engine's plan, and cover cards to lock what's next. LabMix stays below for
 * the full detail.
 */
export function GlassLabOverview({ engine, snap, pool, crateName }: { engine: LabEngine; snap: EngineSnapshot; pool: Pool; crateName?: string }) {
  useTicker(true, 250);
  const starred = useStarredIds();
  const now = snap.now;
  const next = snap.next;
  const played = useMemo(() => new Set([...snap.history.map((h) => h.song.id), ...snap.queue.map((q) => q.id)]), [snap.history, snap.queue]);
  const picks = useMemo(
    () =>
      now
        ? rankCandidates({ song: now.song, analysis: now.analysis }, pool, {
            setBpm: snap.setBpm,
            played,
            mode: snap.mode,
            window: { down: snap.defaults.tempoDown, up: snap.defaults.tempoUp },
            liked: starred,
          }).slice(0, PICKS)
        : [],
    [now, pool, snap.setBpm, played, snap.mode, snap.defaults.tempoDown, snap.defaults.tempoUp, starred],
  );
  const wave = useMemo(() => (now ? waveFromAnalysis(now.analysis) : []), [now]);
  const tempos = useMemo(() => tempoSeries(snap), [snap]);

  // Playheads move every frame (refs, not re-renders): the 250 ms ticker only
  // drives the text. The lanes window starts where you were when this song got
  // locked (or 45 s before the mix), so the line visibly travels to the blend.
  // pick cards: 1st tap selects, 2nd locks (or swaps), 3rd unlocks + clears
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The ranking can reshuffle under your finger (liked songs load late, the
  // queue changes): from your first tap the cards keep their order until you
  // clear the selection or the next song starts playing.
  const [frozenPicks, setFrozenPicks] = useState<Candidate[] | null>(null);
  const nowSongId = now?.song.id;
  useEffect(() => {
    setSelectedId(null);
    setFrozenPicks(null);
  }, [nowSongId]);
  const nowLineRef = useRef<HTMLSpanElement>(null);
  // BPM readouts pulse like a heartbeat: a thump on each bar's downbeat, a tick on the other beats
  const setBpmRef = useRef<HTMLSpanElement>(null);
  const nowBpmRef = useRef<HTMLSpanElement>(null);
  const playingRef = useRef(false);
  useEffect(() => {
    playingRef.current = snap.status === 'playing';
  }, [snap.status]);
  const reduceMotion = useMemo(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    [],
  );
  const grid = now ? { bar0: now.analysis.bar0, barLen: now.analysis.barLen } : null;
  const dur0 = now ? Math.max(1, now.analysis.duration) : 1;
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const p = engine.position('now');
      if (p !== null && grid && grid.barLen > 0 && !reduceMotion) {
        const bars = (p - grid.bar0) / grid.barLen;
        const barPhase = ((bars % 1) + 1) % 1;
        const beat = Math.floor(barPhase * 4);
        const beatPhase = (barPhase * 4) % 1;
        const amp = !playingRef.current ? 0 : beat === 0 ? 0.18 : 0.06;
        const k = amp * Math.exp(-beatPhase * 7);
        for (const el of [setBpmRef.current, nowBpmRef.current]) {
          if (!el) continue;
          el.style.transform = `scale(${(1 + k).toFixed(3)})`;
          el.style.textShadow = beat === 0 && amp ? `0 0 ${Math.round(k * 80)}px currentColor` : 'none';
        }
      }
      if (p !== null) {
        if (nowLineRef.current) nowLineRef.current.style.left = `${Math.min(100, (p / dur0) * 100)}%`;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // grid is derived from now.analysis; re-run when the playing song changes
    // eslint-disable-next-line react-hooks/exhaustive-deps, @eslint-react/exhaustive-deps
  }, [engine, dur0, now?.analysis, reduceMotion]);

  if (!now) return null;

  const playing = snap.status === 'playing';
  const interrupted = playing && !!snap.audio && snap.audio !== 'running';
  const pos = engine.position('now') ?? 0;
  const dur = Math.max(1, now.analysis.duration);
  const played01 = Math.min(1, pos / dur);
  const plan = next?.plan;
  const mixAt = plan ? barTime(now.analysis, plan.entryA) : null;
  const toBlend = engine.secondsToBlend();
  const frozen = next?.state === 'committed' || next?.state === 'mixing';
  const shortCountdown =
    next?.state === 'mixing' ? 'MIXING' : toBlend !== null && toBlend > 0 ? `MIX ${fmtTime(toBlend)}` : next?.state === 'loading' ? '…' : '—';

  const shownPicks = frozenPicks ?? picks;
  return (
    <div className="space-y-2.5">
      {/* Floating set-tempo pill (top right, stays while you scroll) */}
      <div
        className="glass-surface fixed right-3 top-[calc(env(safe-area-inset-top)+var(--top-bar)+0.4rem)] z-30 flex items-center gap-2 rounded-full py-1 pl-2.5 pr-3 shadow-lg"
        role="status"
        aria-label={`Live set${crateName ? ` from ${crateName}` : ''}, ${snap.history.length} tracks, ${Math.round(snap.setBpm)} BPM`}
      >
        <span aria-hidden className="size-1.5 rounded-full bg-success" />
        {/* one song in: no tempo line yet (it was an empty 70 px gap) */}
        {tempos.length > 1 && <Sparkline values={tempos} />}
        <span ref={setBpmRef} className="inline-block origin-center font-mono text-base font-bold will-change-transform">{Math.round(snap.setBpm)}</span>
        <span aria-hidden className="font-mono text-[8px] tracking-[0.12em] text-muted-foreground">BPM</span>
      </div>

      <section className="glass-surface space-y-2 rounded-[20px] p-2.5" aria-label="Now playing">
        <div className="flex items-center gap-2.5">
          <GlassCover albumId={now.song.albumId} className="size-11 rounded-[10px] shadow-md" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-display text-base font-bold leading-tight">{now.song.title}</div>
            <div className="truncate text-xs text-muted-foreground">{now.song.artist}</div>
          </div>
          <span
            ref={nowBpmRef}
            className="inline-block shrink-0 font-mono text-sm font-bold tabular-nums text-primary will-change-transform"
            aria-label={`${(now.analysis.bpm * now.rate).toFixed(1)} BPM`}
          >
            {(now.analysis.bpm * now.rate).toFixed(1)}
          </span>
          <button
            type="button"
            disabled={frozen}
            onClick={() => engine.skipAhead(6)}
            aria-label={plan ? 'Jump to 6 bars before the mix' : 'Jump 16 bars ahead'}
            className="grid size-9 shrink-0 place-items-center rounded-full text-foreground disabled:opacity-40"
          >
            <SkipForward className="size-4" />
          </button>
          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Resume'}
            onClick={() => {
              if (playing) engine.pause();
              else {
                engine.unlockAudio();
                engine.resume();
              }
            }}
            className="grid size-10 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
          >
            {playing ? <Pause className="size-[18px] fill-current" /> : <Play className="ml-0.5 size-[18px] fill-current" />}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-8 shrink-0 font-mono text-[10px] text-muted-foreground">{fmtTime(pos)}</span>
          <div className="relative flex h-7 flex-1 items-center gap-[2px]" aria-hidden>
            {wave.map((h, i) => (
              <span
                key={i}
                className={cn('flex-1 rounded-[1px]', i / wave.length <= played01 ? 'bg-primary' : 'bg-foreground/15')}
                style={{ height: `${Math.round(h * 100)}%` }}
              />
            ))}
            {mixAt !== null && (
              <span className="absolute -inset-y-1 w-0.5 bg-success shadow-[0_0_8px_var(--success)]" style={{ left: `${(mixAt / dur) * 100}%` }} />
            )}
            <span ref={nowLineRef} className="absolute -inset-y-1 w-0.5 rounded bg-foreground shadow-[0_0_6px_var(--foreground)]" style={{ left: `${played01 * 100}%` }} />
          </div>
          <span className={cn('shrink-0 font-mono text-[10px]', frozen ? 'text-primary' : 'text-success')}>{shortCountdown}</span>
        </div>
        {interrupted && (
          <button type="button" onClick={() => engine.unlockAudio()} className="flex w-full items-center gap-1.5 rounded-lg bg-warning/10 px-2 py-1.5 text-left text-[11px] text-warning">
            <AlertTriangle className="size-3.5 shrink-0" /> The phone paused the audio (a call or another app). Tap to resume.
          </button>
        )}
      </section>


      <LabTimeline engine={engine} snap={snap} />

      <LabPads engine={engine} snap={snap} className="pt-2.5" />

      <KnownExits engine={engine} snap={snap} pool={pool} className="pt-2.5" />

      {shownPicks.length > 0 && (
        <section aria-labelledby="glass-lab-picks" className="space-y-2 pt-2.5">
          <div className="flex items-baseline justify-between">
            <h2 id="glass-lab-picks" className="font-display text-[17px] font-bold">Pick what’s next</h2>
            <span className="font-mono text-[10px] tracking-[0.1em] text-muted-foreground">−{snap.defaults.tempoDown}…+{snap.defaults.tempoUp} %</span>
          </div>
          <div className="-mx-1 flex gap-2.5 overflow-x-auto px-1 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {shownPicks.map((c, idx) => {
              const isNext = next?.song.id === c.song.id;
              const isSel = !isNext && selectedId === c.song.id;
              const preparing = isNext && next?.state === 'loading';
              const near = Math.abs(c.bpmDelta) <= 0.02 * snap.setBpm;
              const swaps = !!next && next.state !== 'failed' && !isNext;
              const onTap = () => {
                const step = isNext ? 'unlock' : isSel ? 'lock' : 'select';
                labLog('card tap', { song: `${c.song.artist} – ${c.song.title}`, step, idx, next: next?.song.title, state: next?.state });
                if (isNext) {
                  engine.unlock();
                  setSelectedId(null);
                  setFrozenPicks(null);
                } else if (isSel) {
                  void engine.lock(c.song);
                } else {
                  setSelectedId(c.song.id);
                  if (!frozenPicks) setFrozenPicks(shownPicks);
                }
              };
              return (
                <button
                  key={c.song.id}
                  type="button"
                  disabled={frozen}
                  aria-pressed={isNext || isSel}
                  onClick={onTap}
                  aria-label={
                    isNext ? `${c.song.title} is locked next. Tap to unlock` : isSel ? `Tap again to ${swaps ? 'swap in' : 'lock'} ${c.song.title}` : `Select ${c.song.title}`
                  }
                  className={cn(
                    'glass-surface flex w-32 shrink-0 flex-col gap-2 rounded-[18px] p-2 text-left transition-[border-color,box-shadow] disabled:opacity-60 [-webkit-tap-highlight-color:transparent]',
                    isNext && 'border-success/70 shadow-[0_0_18px_color-mix(in_oklch,var(--success)_35%,transparent)]',
                    isSel && 'border-primary/80 shadow-[0_0_18px_color-mix(in_oklch,var(--primary)_40%,transparent)]',
                  )}
                >
                  <span className="relative block">
                    <GlassCover albumId={c.song.albumId} className="aspect-square w-full rounded-xl" />
                    {(isSel || isNext) && (
                      <span
                        className={cn(
                          'absolute inset-x-1 bottom-1 rounded-lg px-1.5 py-1 text-center text-[10px] font-semibold leading-tight backdrop-blur-md',
                          isNext ? 'bg-success/85 text-[#0A090E]' : 'bg-primary/85 text-primary-foreground',
                        )}
                      >
                        {isNext ? (preparing ? 'Preparing…' : 'Locked · tap to clear') : `Tap again to ${swaps ? 'swap' : 'lock'}`}
                      </span>
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold">{c.song.title}</span>
                    <span className="block truncate text-[11px] text-muted-foreground">{c.song.artist}</span>
                  </span>
                  <span className="flex items-center justify-between font-mono text-[11px]">
                    <span className={near ? 'text-success' : 'text-muted-foreground'}>{c.analysis.bpm.toFixed(0)}</span>
                    <span className={cn('flex items-center gap-1', isNext ? 'text-success' : isSel ? 'text-primary' : 'text-muted-foreground')}>
                      {isNext ? (preparing ? 'PREPARING' : 'LOCKED') : isSel ? (swaps ? 'TAP: SWAP' : 'TAP: LOCK') : <><Lock className="size-3" /> SELECT</>}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
