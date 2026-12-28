import { createFileRoute, redirect } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import {
  NativeAudio,
  isNativeAudioAvailable,
  type NativePlaybackState,
  type NativeTrack,
} from '@/lib/mobile/native-audio';

/**
 * /debug/native-audio — clean test bench for the iOS NativeAudio plugin.
 *
 * __root.tsx renders /debug/* without AppLayout/PlayerBar, so the web player's
 * <audio> decks and AudioContext never mount here: the only audio is native.
 * Real Navidrome songs via /api/navidrome/stream/$id (absolute URL, since
 * AVPlayer has its own HTTP stack and does not see WKWebView cookies).
 *
 * The event log persists in localStorage so a long locked run can be reviewed
 * after unlocking.
 */
export const Route = createFileRoute('/debug/native-audio')({
  beforeLoad: async ({ context }) => {
    if (!context.user) throw redirect({ to: '/login' });
  },
  component: NativeAudioDebugPage,
});

const LS_LOG = 'aidj-debug-native-audio-log-v1';
const LS_QUEUE = 'aidj-debug-native-audio-queue-v1';
const MAX_LINES = 6000;
const GAP_MS = 2500;

type Level = '' | 'ok' | 'warn' | 'err' | 'info';
interface LogLine { t: string; c: Level }
interface SearchSong { id: string; title?: string; name?: string; artist?: string; album?: string; duration?: number }

const levelClass: Record<Level, string> = {
  '': 'text-foreground/80',
  ok: 'text-green-500',
  warn: 'text-amber-500',
  err: 'text-red-500',
  info: 'text-sky-500',
};

function stamp(d = new Date()) {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function fmt(sec?: number | null) {
  if (sec == null || !Number.isFinite(sec)) return '?';
  return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
}

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function toTrack(s: SearchSong): NativeTrack {
  return {
    id: s.id,
    url: `${window.location.origin}/api/navidrome/stream/${s.id}`,
    title: s.title || s.name || s.id,
    artist: s.artist || '',
    album: s.album,
    durationSec: s.duration,
  };
}

function NativeAudioDebugPage() {
  const [lines, setLines] = useState<LogLine[]>([]);
  const linesRef = useRef<LogLine[]>([]);
  const logBoxRef = useRef<HTMLDivElement>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchSong[]>([]);
  const [searching, setSearching] = useState(false);
  const [queue, setQueue] = useState<NativeTrack[]>([]);
  const queueRef = useRef<NativeTrack[]>([]);
  const [curIdx, setCurIdx] = useState(0);
  const curIdxRef = useRef(0);

  const [seekSec, setSeekSec] = useState(60);
  const [xfMs, setXfMs] = useState(4000);
  const [autoXf, setAutoXf] = useState(true);
  const autoXfRef = useRef(true);

  const [state, setState] = useState<NativePlaybackState | null>(null);
  const [stats, setStats] = useState({ posEvents: 0, gaps: 0, maxGapMs: 0 });
  const track = useRef({
    last: null as NativePlaybackState | null,
    lastWall: 0,
    posEvents: 0,
    gaps: 0,
    maxGapMs: 0,
    lastAudioState: null as string | null,
    lastPlayerState: null as string | null,
    hiddenAt: 0,
    hiddenPosEvents: 0,
  });

  const available = typeof window !== 'undefined' && isNativeAudioAvailable();

  // ---- log ------------------------------------------------------------------
  const persist = useCallback((now = false) => {
    const write = () => {
      try { localStorage.setItem(LS_LOG, JSON.stringify(linesRef.current)); } catch { /* quota */ }
    };
    if (now) { write(); return; }
    if (saveTimer.current) return;
    saveTimer.current = setTimeout(() => { saveTimer.current = null; write(); }, 250);
  }, []);

  const log = useCallback((msg: string, c: Level = '') => {
    const next = [...linesRef.current, { t: `${stamp()} ${msg}`, c }];
    if (next.length > MAX_LINES) next.splice(0, next.length - MAX_LINES);
    linesRef.current = next;
    setLines(next);
    persist();
  }, [persist]);

  useEffect(() => {
    const box = logBoxRef.current;
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 60) box.scrollTop = box.scrollHeight;
  }, [lines]);

  // ---- native calls -----------------------------------------------------------
  const call = useCallback(async <K extends 'prepare' | 'play' | 'pause' | 'resume' | 'seek' | 'crossfadeTo' | 'setQueue' | 'getState'>(
    name: K, ...args: Parameters<typeof NativeAudio[K]>
  ) => {
    const t0 = performance.now();
    log(`→ ${name}${args.length ? ' ' + JSON.stringify(args[0]) : ''}`);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = await (NativeAudio[name] as any)(...args);
      log(`← ${name} ok ${Math.round(performance.now() - t0)}ms${r ? ' ' + JSON.stringify(r) : ''}`, 'ok');
      return r;
    } catch (e) {
      log(`← ${name} FAILED: ${(e as Error)?.message ?? String(e)}`, 'err');
    }
  }, [log]);

  const xfMsRef = useRef(xfMs);
  useEffect(() => { xfMsRef.current = xfMs; }, [xfMs]);
  const setIdx = (i: number) => { curIdxRef.current = i; setCurIdx(i); };

  const crossfadeTo = useCallback((delta: number, why: string) => {
    const q = queueRef.current;
    if (!q.length) { log('crossfade: queue empty', 'warn'); return; }
    const i = (((curIdxRef.current + delta) % q.length) + q.length) % q.length;
    setIdx(i);
    log(`crossfade (${why}) → [${i}] ${q[i].artist} – ${q[i].title}`, 'info');
    void call('crossfadeTo', { track: q[i], durationMs: xfMsRef.current });
  }, [call, log]);
  useEffect(() => { autoXfRef.current = autoXf; }, [autoXf]);
  useEffect(() => { queueRef.current = queue; try { localStorage.setItem(LS_QUEUE, JSON.stringify(queue)); } catch { /* */ } }, [queue]);

  // ---- mount: restore, listeners, lifecycle -----------------------------------
  useEffect(() => {
    linesRef.current = loadJSON<LogLine[]>(LS_LOG, []);
    setLines(linesRef.current);
    setQueue(loadJSON<NativeTrack[]>(LS_QUEUE, []));
    log(`==== /debug/native-audio load (restored ${linesRef.current.length} lines) ====`, 'info');
    log(`platform=${Capacitor.getPlatform()} native=${Capacitor.isNativePlatform()} ` +
        `pluginAvailable=${Capacitor.isPluginAvailable('NativeAudio')} origin=${window.location.origin}`,
        isNativeAudioAvailable() ? 'ok' : 'err');

    const s = track.current;
    const handles: Promise<PluginListenerHandle>[] = [];

    handles.push(NativeAudio.addListener('positionChange', (p) => {
      const now = Date.now();
      s.posEvents++;
      if (document.hidden) s.hiddenPosEvents++;
      if (s.lastWall) {
        const dt = now - s.lastWall;
        if (dt > GAP_MS) {
          s.gaps++; s.maxGapMs = Math.max(s.maxGapMs, dt);
          log(`positionChange GAP ${(dt / 1000).toFixed(1)}s (pos ${fmt(s.last?.positionSec)} → ${fmt(p.positionSec)}, hidden=${document.hidden})`, 'warn');
        }
        if (p.isPlaying && s.last?.isPlaying && s.last.songId === p.songId && dt < 5000) {
          const dpos = p.positionSec - s.last.positionSec;
          if (Math.abs(dpos - dt / 1000) > 2) log(`position drift: wall +${(dt / 1000).toFixed(1)}s, pos +${dpos.toFixed(1)}s`, 'warn');
        }
        if (s.last && s.last.songId !== p.songId) log(`songId ${s.last.songId} → ${p.songId}`, 'info');
        if (s.last && s.last.isPlaying !== p.isPlaying) log(`isPlaying ${s.last.isPlaying} → ${p.isPlaying}`, p.isPlaying ? 'ok' : 'warn');
        // Native isPlaying is rate>0 (intent). A frozen position while "playing" = stalled/buffering.
        if (p.isPlaying && s.last?.isPlaying && s.last.songId === p.songId && p.positionSec === s.last.positionSec) {
          log(`STALL: isPlaying=true but position stuck at ${fmt(p.positionSec)} (playerState=${p.playerState ?? '?'})`, 'err');
        }
      }
      s.last = p; s.lastWall = now;
      if (s.posEvents % 30 === 0) {
        log(`tick #${s.posEvents} pos=${fmt(p.positionSec)}/${fmt(p.durationSec)} song=${p.songId} playing=${p.isPlaying} hidden=${document.hidden}`);
      }
      setState(p);
      setStats({ posEvents: s.posEvents, gaps: s.gaps, maxGapMs: s.maxGapMs });
    }));

    handles.push(NativeAudio.addListener('audioStateChange', (p) => {
      // Rev 2 emits transitions only; older plugins emitted every tick, so still dedupe.
      if (p.playerState !== undefined && p.playerState !== s.lastPlayerState) {
        log(`playerState ${s.lastPlayerState} → ${p.playerState} (audible=${p.isAudible}, pos ${fmt(p.positionSec)})`,
            p.playerState === 'failed' ? 'err' : p.playerState === 'playing' ? 'ok' : 'info');
        s.lastPlayerState = p.playerState;
      }
      if (p.audioState !== s.lastAudioState) {
        log(`audioState ${s.lastAudioState} → ${p.audioState} (pos ${fmt(p.positionSec)})`, p.audioState === 'interrupted' ? 'err' : 'info');
        s.lastAudioState = p.audioState;
      }
    }));

    handles.push(NativeAudio.addListener('diagnostic', (d) => log(`native: ${d.message}`, 'warn')));
    handles.push(NativeAudio.addListener('recovery', (r) => {
      log(`RECOVERY ${r.reason} at ${fmt(r.positionSec)} (retries left ${r.retriesLeft})`, 'err');
    }));

    handles.push(NativeAudio.addListener('trackChanged', (e) => {
      log(`trackChanged (${e.reason}) ${e.previousSongId} → ${e.songId} at ${fmt(e.previousPositionSec)}`, 'info');
      const i = queueRef.current.findIndex((t) => t.id === e.songId);
      if (i >= 0) setIdx(i);
    }));

    handles.push(NativeAudio.addListener('trackEnded', (e) => {
      log(`trackEnded songId=${e.songId}`, 'info');
      if (autoXfRef.current) crossfadeTo(1, 'trackEnded');
    }));

    handles.push(NativeAudio.addListener('remoteCommand', (e) => {
      log(`remoteCommand ${e.command}${e.positionSec != null ? ` ${fmt(e.positionSec)}` : ''}`, 'info');
      if (!autoXfRef.current) return;
      if (e.command === 'next') crossfadeTo(1, 'remote next');
      if (e.command === 'previous') crossfadeTo(-1, 'remote previous');
    }));

    const onVis = () => {
      if (document.hidden) {
        s.hiddenAt = Date.now(); s.hiddenPosEvents = 0;
        log('visibility: hidden (lock/background)', 'warn');
        persist(true);
      } else {
        const dur = s.hiddenAt ? (Date.now() - s.hiddenAt) / 1000 : 0;
        log(`visibility: visible after ${dur.toFixed(0)}s; positionChange while hidden: ${s.hiddenPosEvents} (~${Math.round(dur)} expected)`, 'ok');
        s.hiddenAt = 0;
        void call('getState');
      }
    };
    const onHide = () => { log('pagehide'); persist(true); };
    const onOnline = () => log('network: online', 'ok');
    const onOffline = () => log('network: offline', 'warn');
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    let lastBeat = Date.now();
    const beat = setInterval(() => {
      const now = Date.now(), dt = now - lastBeat;
      if (dt > 3000) log(`JS timers suspended ~${(dt / 1000).toFixed(1)}s (hidden=${document.hidden})`, 'warn');
      lastBeat = now;
    }, 1000);

    return () => {
      handles.forEach((h) => void h.then((x) => x.remove()));
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      clearInterval(beat);
      persist(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- search ---------------------------------------------------------------
  const doSearch = async () => {
    if (!query.trim()) return;
    setSearching(true);
    try {
      const res = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, limit: 30 }),
      });
      const json = await res.json();
      const songs: SearchSong[] = json.data ?? [];
      setResults(songs);
      log(`search "${query}": ${songs.length} songs`);
    } catch (e) {
      log(`search failed: ${(e as Error).message}`, 'err');
    } finally {
      setSearching(false);
    }
  };

  const playIdx = (i: number) => {
    const t = queueRef.current[i];
    if (!t) { log('queue empty: search and add songs first', 'warn'); return; }
    setIdx(i);
    void call('play', t);
  };

  const copyLog = async () => {
    const text = linesRef.current.map((l) => l.t).join('\n');
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta);
      ta.select(); document.execCommand('copy'); ta.remove();
    }
    log(`copied ${linesRef.current.length} lines`, 'ok');
  };

  const clearLog = () => {
    if (!confirm('Clear the saved log?')) return;
    linesRef.current = []; setLines([]); persist(true); log('log cleared');
  };

  const cur = queue[curIdx];

  return (
    <div className="min-h-svh bg-background p-3 pt-[max(12px,env(safe-area-inset-top))] text-sm">
      <h1 className="mb-2 text-lg font-semibold">NativeAudio debug</h1>

      <pre className="mb-3 whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-xs">
        {`plugin: ${available ? 'ok' : 'NOT AVAILABLE (web shim)'}\n` +
         `queue: [${curIdx}/${queue.length}] ${cur ? `${cur.artist} – ${cur.title}` : '-'}\n` +
         `song: ${state?.songId || '-'}  pos ${fmt(state?.positionSec)} / ${fmt(state?.durationSec)}  playing ${state?.isPlaying ?? '-'}\n` +
         `audioState: ${state?.audioState ?? '-'}  playerState: ${state?.playerState ?? '-'}  audible: ${state?.isAudible ?? '-'}  retries: ${state?.retriesLeft ?? '-'}\n` +
         `posEvents ${stats.posEvents}  gaps>${GAP_MS / 1000}s ${stats.gaps}  maxGap ${(stats.maxGapMs / 1000).toFixed(1)}s`}
      </pre>

      <div className="mb-2 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void call('prepare')}>prepare</Button>
        <Button size="sm" onClick={() => playIdx(curIdx)}>play [{curIdx}]</Button>
        <Button size="sm" variant="secondary" onClick={() => void call('pause')}>pause</Button>
        <Button size="sm" variant="secondary" onClick={() => void call('resume')}>resume</Button>
        <Button size="sm" variant="secondary" onClick={() => void call('getState')}>getState</Button>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input type="number" value={seekSec} onChange={(e) => setSeekSec(Number(e.target.value))}
               className="w-20 rounded-md border bg-background px-2 py-1 font-mono" />
        <Button size="sm" variant="secondary" onClick={() => void call('seek', { positionSec: seekSec })}>seek (s)</Button>
        <Button size="sm" variant="secondary" onClick={() => {
          const d = state?.durationSec;
          if (!d) { log('duration unknown: play first', 'warn'); return; }
          void call('seek', { positionSec: Math.max(0, d - 15) });
        }}>seek end−15s</Button>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input type="number" step={500} value={xfMs} onChange={(e) => setXfMs(Number(e.target.value))}
               className="w-20 rounded-md border bg-background px-2 py-1 font-mono" />
        <Button size="sm" variant="secondary" onClick={() => crossfadeTo(1, 'button')}>crossfade next (ms)</Button>
        <Button size="sm" variant="secondary" onClick={() => void call('setQueue', { tracks: queue.slice(curIdx + 1), currentSongId: queue[curIdx]?.id ?? null, crossfadeSec: xfMs / 1000, repeatMode: 'off' })}>setQueue</Button>
        <label className="flex items-center gap-1 text-xs">
          <input type="checkbox" checked={autoXf} onChange={(e) => setAutoXf(e.target.checked)} />
          auto-crossfade on trackEnded / remote next
        </label>
      </div>

      <div className="mb-2 flex gap-2">
        <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void doSearch()}
               placeholder="search library…" className="flex-1 rounded-md border bg-background px-2 py-1" />
        <Button size="sm" onClick={() => void doSearch()} disabled={searching}>{searching ? '…' : 'search'}</Button>
      </div>
      {results.length > 0 && (
        <div className="mb-2 max-h-48 overflow-auto rounded-md border">
          <div className="flex justify-end gap-2 border-b p-1">
            <Button size="sm" variant="ghost" onClick={() => setQueue((q) => [...q, ...results.map(toTrack)])}>add all</Button>
            <Button size="sm" variant="ghost" onClick={() => setResults([])}>close</Button>
          </div>
          {results.map((s) => (
            <button key={s.id} type="button" onClick={() => setQueue((q) => [...q, toTrack(s)])}
                    className="block w-full truncate border-b px-2 py-1.5 text-left text-xs last:border-0">
              + {s.artist} – {s.title || s.name} <span className="text-muted-foreground">{fmt(s.duration)}</span>
            </button>
          ))}
        </div>
      )}
      {queue.length > 0 && (
        <div className="mb-2 max-h-40 overflow-auto rounded-md border">
          <div className="flex justify-between border-b p-1 text-xs">
            <span className="px-1 py-1 text-muted-foreground">queue (tap to play)</span>
            <Button size="sm" variant="ghost" onClick={() => { setQueue([]); setIdx(0); }}>clear queue</Button>
          </div>
          {queue.map((t, i) => (
            <button key={`${t.id}-${i}`} type="button" onClick={() => playIdx(i)}
                    className={`block w-full truncate border-b px-2 py-1.5 text-left text-xs last:border-0 ${i === curIdx ? 'bg-muted font-semibold' : ''}`}>
              {i}. {t.artist} – {t.title}
            </button>
          ))}
        </div>
      )}

      <div className="mb-2 flex gap-2">
        <Button size="sm" variant="outline" onClick={() => void copyLog()}>copy log</Button>
        <Button size="sm" variant="outline" onClick={() => log('---- MARKER ----', 'info')}>marker</Button>
        <Button size="sm" variant="outline" onClick={clearLog}>clear log</Button>
      </div>
      <div ref={logBoxRef} className="h-[45vh] overflow-auto whitespace-pre-wrap break-all rounded-md bg-black p-2 font-mono text-[11px]">
        {lines.map((l, i) => <div key={i} className={levelClass[l.c]}>{l.t}</div>)}
      </div>
    </div>
  );
}
