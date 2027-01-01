import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getLabEngine, type EngineSnapshot } from '@/lib/dj-lab/engine';
import { analyseSong, getCachedAnalysis, isPhone, loadCrate, loadStarredIds, MAX_TRACK_SEC, type LabSong } from '@/lib/dj-lab/crate';
import { labLog } from '@/lib/dj-lab/log';
import { memTestRunning } from '@/lib/dj-lab/memtest';
import type { TrackAnalysis } from '@/lib/dj-lab/analysis';

const noSubscribe = () => () => {};
/** false in the server render and during hydration, true after: gate what comes from localStorage */
export function useHydrated() {
  return useSyncExternalStore(noSubscribe, () => true, () => false);
}

export function useLabEngine() {
  const engine = getLabEngine();
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  return { engine, snap };
}

/** Re-render every `ms` while `active` (countdowns, bar counters). */
export function useTicker(active: boolean, ms = 250) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick((t) => t + 1), ms);
    return () => clearInterval(id);
  }, [active, ms]);
}

export interface CrateState {
  songs: LabSong[];
  analyses: Map<string, TrackAnalysis>;
  loading: boolean;
  scanning: boolean;
  done: number;
  failed: number;
  /** songs not analysed yet that wait for the set to end (phones) */
  waiting: number;
  /** left out: longer than MAX_TRACK_SEC (whole DJ sets) */
  tooLong: number;
  error?: string;
}

const EMPTY: CrateState = { songs: [], analyses: new Map(), loading: false, scanning: false, done: 0, failed: 0, waiting: 0, tooLong: 0 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** a song whose download a lock cancelled is tried again, this many times */
const MAX_TRIES = 3;

const NO_STARS = new Set<string>();

/** Ids of your liked songs, for their head start in the ranking (#385). Empty until loaded, or if it fails. */
export function useStarredIds(): Set<string> {
  const q = useQuery({ queryKey: ['dj-lab', 'starred'], queryFn: loadStarredIds, staleTime: 5 * 60_000 });
  return q.data ?? NO_STARS;
}

/**
 * Load a crate and analyse its songs one at a time in the background (IndexedDB-cached). Not keyed
 * on the set tempo: changing it would re-fetch the whole crate.
 *
 * The scan gets out of a set's way: a set or lock that starts loading cancels the scan's download
 * (the song goes back in the queue). On a phone the scan pauses for the whole set (already analysed
 * songs still load from the cache): every mid-set crash in the flight recorder was the scan decoding
 * a song next to the two decks. A decode needs memory for the song's full length at the file's rate
 * (~120 MB for a 5-minute extended mix, whatever the download size).
 */
export function useCrate(crateId: string | null): CrateState {
  const [state, setState] = useState<CrateState>(EMPTY);
  useEffect(() => {
    if (!crateId) {
      setState(EMPTY);
      return;
    }
    const engine = getLabEngine();
    let cancelled = false;
    let current: AbortController | null = null;
    // a lock needs the network more than the scan does
    const unsubscribe = engine.subscribe(() => {
      const snap = engine.getSnapshot();
      if (snap.status === 'loading' || snap.next?.state === 'loading') current?.abort();
    });
    setState({ ...EMPTY, loading: true });
    (async () => {
      let songs: LabSong[];
      try {
        songs = await loadCrate(crateId);
      } catch (e) {
        if (!cancelled) setState({ ...EMPTY, error: (e as Error).message });
        return;
      }
      if (cancelled) return;
      const tooLong = songs.filter((s) => s.duration > MAX_TRACK_SEC);
      if (tooLong.length) {
        songs = songs.filter((s) => s.duration <= MAX_TRACK_SEC);
        labLog('crate: left out, too long', { songs: tooLong.map((s) => `${s.artist} – ${s.title} (${Math.round(s.duration / 60)} min)`) });
      }
      const analyses = new Map<string, TrackAnalysis>();
      const queue = [...songs];
      const waiting: LabSong[] = [];
      const tries = new Map<string, number>();
      const pauseForSet = isPhone();
      // a set, or the phone memory test, has the memory
      const live = () => engine.getSnapshot().status !== 'idle' || memTestRunning();
      let done = 0;
      let failed = 0;
      const publish = (scanning: boolean) => {
        if (!cancelled) setState({ songs, analyses: new Map(analyses), loading: false, scanning, done, failed, waiting: waiting.length, tooLong: tooLong.length });
      };
      publish(true);
      while (!cancelled && (queue.length || waiting.length)) {
        while (!cancelled && engine.getSnapshot().next?.state === 'loading') await sleep(500);
        let song = queue.shift();
        if (!song) {
          // only songs waiting for the set to end are left
          if (live()) {
            await sleep(2000);
            continue;
          }
          song = waiting.shift()!;
        } else if (pauseForSet && live()) {
          // mid-set on a phone: only what's cached already
          const cached = await getCachedAnalysis(song.id);
          if (cached) {
            analyses.set(song.id, cached);
            done++;
          } else waiting.push(song);
          publish(true);
          continue;
        }
        current = new AbortController();
        try {
          analyses.set(song.id, await analyseSong(song, undefined, undefined, current.signal));
          done++;
        } catch (e) {
          if (cancelled) return;
          const n = (tries.get(song.id) ?? 0) + 1;
          tries.set(song.id, n);
          // cancelled for a lock: try it again after
          if ((e as Error).name === 'AbortError' && n < MAX_TRIES) queue.unshift(song);
          else failed++;
        } finally {
          current = null;
        }
        publish(true);
      }
      publish(false);
    })();
    return () => {
      cancelled = true;
      current?.abort();
      unsubscribe();
    };
  }, [crateId]);
  return state;
}

type Pool = { song: LabSong; analysis: TrackAnalysis }[];

/**
 * The crate plus the queued songs from outside it, so the queue can say how those come in (a tempo jump moves
 * the whole set). One at a time and never next to a lock; a phone, short of memory mid-set, only reads the cache.
 */
export function useQueuePool(pool: Pool, snap: EngineSnapshot): Pool {
  // null: tried, without a result
  const [extra, setExtra] = useState<ReadonlyMap<string, TrackAnalysis | null>>(new Map());
  const inCrate = useMemo(() => new Set(pool.map((p) => p.song.id)), [pool]);
  const missing = snap.next?.state === 'loading' ? undefined : snap.queue.find((s) => !inCrate.has(s.id) && !extra.has(s.id));
  useEffect(() => {
    if (!missing) return;
    const load = new AbortController();
    void (isPhone() ? getCachedAnalysis(missing.id) : analyseSong(missing, undefined, undefined, load.signal))
      .catch(() => null)
      .then((a) => {
        if (!load.signal.aborted) setExtra((m) => new Map(m).set(missing.id, a));
      });
    return () => load.abort();
  }, [missing]);
  return useMemo(() => {
    const more = snap.queue.flatMap((song) => {
      const analysis = inCrate.has(song.id) ? null : extra.get(song.id);
      return analysis ? [{ song, analysis }] : [];
    });
    return more.length ? [...pool, ...more] : pool;
  }, [pool, inCrate, extra, snap.queue]);
}

export const fmtTime = (s: number) => {
  const neg = s < 0;
  const v = Math.abs(Math.round(s));
  return `${neg ? '-' : ''}${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`;
};
