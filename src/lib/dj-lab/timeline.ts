/**
 * The whole set as a timeline: what played (as heard), what's playing (with its playhead), the locked
 * song, and everything after it. In a replay that's the rest of the set; in a looping replay, one more
 * time round, back into the opener. Each song carries how it comes in (transition kind and length): the
 * plan once it's locked, else the recipe a replayed set brings along.
 */
import type { LabSong } from './crate';
import type { EngineSnapshot, NextState, ReplayEntry } from './engine';
import type { Recipe, TransitionKind } from './plan';

export type TimelineState = 'played' | 'now' | 'next' | 'upcoming';

export interface TimelineItem {
  key: string;
  song: LabSong;
  state: TimelineState;
  /** seconds it's heard for: as played, or expected (the file's length at the set tempo) */
  seconds: number;
  /** how it comes in; undefined for the opener */
  inKind?: TransitionKind;
  inBars?: number;
  /** the transition comes from a saved set (predetermined), not the rules of the moment */
  planned?: boolean;
  /** the locked song's state */
  nextState?: NextState;
  /** the song a loop goes back to */
  loopsBack?: boolean;
}

export interface Timeline {
  items: TimelineItem[];
  loop: boolean;
  /** how many times the opener has played (a loop's lap), at least 1 once the set runs */
  lap: number;
}

const KIND_LABEL: Record<TransitionKind, string> = {
  chain: 'Chain',
  swap: 'Swap',
  droplands: 'Drop lands',
  longoutro: 'Long outro',
  intro: 'Intro mix',
  cut: 'Cut',
  playout: 'Play out',
  jump: 'Tempo jump',
};

export const kindLabel = (k?: TransitionKind) => (k ? KIND_LABEL[k] : undefined);

/** The file's length at the set tempo (a song stretched faster plays shorter). */
const expected = (song: LabSong, setBpm: number) => (song.bpm && setBpm ? (song.duration * song.bpm) / setBpm : song.duration);

const recipeKind = (r?: Recipe): TransitionKind | undefined => r?.kind;

export function timelineFromSnap(snap: EngineSnapshot): Timeline {
  const items: TimelineItem[] = [];
  const h = snap.history;
  const replay = snap.replay;
  const opener = replay?.entries[0]?.song.id;
  const planned = (id: string) => !!replay?.entries.some((e) => e.song.id === id && e.recipe);

  h.forEach((e, i) => {
    const last = i === h.length - 1;
    const isNow = last && !!snap.now && snap.now.song.id === e.song.id;
    const seconds = !last
      ? h[i + 1].at - e.at
      : isNow && snap.now?.analysis?.duration
        ? snap.now.analysis.duration / snap.now.rate
        : expected(e.song, snap.setBpm);
    items.push({
      key: `h${i}`,
      song: e.song,
      state: isNow ? 'now' : 'played',
      seconds,
      inKind: i === 0 ? undefined : (e.plan?.kind ?? recipeKind(e.recipe)),
      inBars: i === 0 ? undefined : (e.plan?.N ?? e.recipe?.bars),
      planned: i > 0 && planned(e.song.id),
    });
  });

  const next = snap.next;
  if (next) {
    items.push({
      key: 'next',
      song: next.song,
      state: 'next',
      seconds: expected(next.song, snap.setBpm),
      inKind: next.plan?.kind ?? recipeKind(next.recipe),
      inBars: next.plan?.N ?? next.recipe?.bars,
      planned: planned(next.song.id),
      nextState: next.state,
      loopsBack: !!replay?.loop && next.song.id === opener,
    });
  }

  for (const [i, e] of upcoming(snap).entries()) {
    items.push({
      key: `u${i}`,
      song: e.song,
      state: 'upcoming',
      seconds: expected(e.song, snap.setBpm),
      inKind: recipeKind(e.recipe),
      inBars: e.recipe?.bars,
      planned: !!e.recipe,
      loopsBack: !!replay?.loop && e.song.id === opener,
    });
  }

  const lap = opener ? Math.max(1, h.filter((e) => e.song.id === opener).length) : 1;
  return { items, loop: !!replay?.loop, lap };
}

/** What comes after the locked song (or the playing one): the queue, else the rest of a replay. */
function upcoming(snap: EngineSnapshot): ReplayEntry[] {
  const fromId = snap.next?.song.id ?? snap.now?.song.id;
  if (snap.queue.length) return snap.queue.filter((s) => s.id !== fromId).map((song) => ({ song }));
  const replay = snap.replay;
  if (!replay || !fromId) return [];
  const list = replay.entries;
  const at = list.findIndex((e) => e.song.id === fromId);
  if (replay.loop) {
    // one more time round, ending on the song before the one locked
    if (at < 0) return list;
    return [...list.slice(at + 1), ...list.slice(0, at)];
  }
  const heard = new Set(snap.history.map((e) => e.song.id));
  return list.filter((e) => e.song.id !== fromId && !heard.has(e.song.id));
}

/** A set before it starts: every song in order, with the transitions it's planned with. */
export function timelineFromEntries(entries: ReplayEntry[], setBpm: number, loop: boolean): Timeline {
  return {
    loop,
    lap: 1,
    items: entries.map((e, i) => ({
      key: `p${i}`,
      song: e.song,
      state: 'upcoming' as const,
      seconds: expected(e.song, setBpm),
      inKind: i === 0 ? undefined : recipeKind(e.recipe),
      inBars: i === 0 ? undefined : e.recipe?.bars,
      planned: i > 0 && !!e.recipe,
    })),
  };
}

export function clock(sec: number): string {
  const v = Math.max(0, Math.round(sec));
  const h = Math.floor(v / 3600);
  const m = Math.floor((v % 3600) / 60);
  const s = String(v % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
