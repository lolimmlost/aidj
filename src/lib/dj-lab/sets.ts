/**
 * Lab sets kept in this browser, so a tracklist survives Stop and reloads (the engine's history is
 * memory-only). Saved on every transition; the newest 20 sets are kept. Each is also copied to the server
 * (/storage/sets), so a set can be rendered offline with its cues (#392).
 */
import { canonicalNavidromeId } from '@/lib/utils/navidrome-id';
import type { MixMode, Recipe, TransitionPlan } from './plan';
import { liveThumbs, loadVotes } from './votes';

export interface SavedTrack {
  id: string;
  title: string;
  artist: string;
  /** seconds from the start of the set to when it became audible */
  at: number;
  /** how it came in */
  kind?: string;
  bars?: number;
  lockMs?: number | null;
  locked?: boolean;
  /** the picker choices it was mixed with (#375), e.g. "play out · first drop" */
  choice?: string;
  /** the full recipe it came in with, so a replay mixes it the same way */
  recipe?: Recipe;
  /** where the transition sat on both tracks' bar grids, kept for cue-exact replays later */
  cues?: SavedCues;
  /** the beat-lock correction B was placed with, when one was used (s, and rate trim) */
  lockShift?: number;
  lockDrift?: number;
  /** your thumb on how it came in: kept with the set on the server, so it counts on every device */
  thumb?: 'up' | 'down';
}

export type SavedCues = Pick<TransitionPlan, 'kind' | 'entryA' | 'cueB' | 'N' | 'S' | 'kill' | 'bass' | 'endA' | 'deB' | 'hold' | 'jump'>;

export function cuesOf(p: TransitionPlan): SavedCues {
  return { kind: p.kind, entryA: p.entryA, cueB: p.cueB, N: p.N, S: p.S, kill: p.kill, bass: p.bass, endA: p.endA, deB: p.deB, hold: p.hold, jump: p.jump };
}

export interface SavedSet {
  id: string;
  startedAt: string;
  updatedAt: string;
  setBpm: number;
  mode: MixMode;
  tracks: SavedTrack[];
  /** the set this one plays again (a replay, or a replay continued from where it stopped, #569) */
  replayOf?: string;
}

const KEY = 'aidj:dj-lab:sets';
const KEEP = 20;

export function loadSets(): SavedSet[] {
  try {
    const sets = JSON.parse(localStorage.getItem(KEY) ?? '[]') as SavedSet[];
    // sets saved before Navidrome 0.64 re-encoded its ids name their songs by the old ids
    return sets.map((s) => ({ ...s, tracks: s.tracks.map((t) => ({ ...t, id: canonicalNavidromeId(t.id) })) }));
  } catch {
    return [];
  }
}

function write(sets: SavedSet[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(sets.slice(0, KEEP)));
  } catch {
    // storage blocked or full: the set still shows this session
  }
}

/** Insert or update a set (newest first), and copy it to the server. */
export function saveSet(set: SavedSet) {
  write([set, ...loadSets().filter((s) => s.id !== set.id)]);
  uploadSet(set);
}

const ENDPOINT = '/api/dj/lab-sets';

/** The set with the thumbs this browser has for its transitions (votes.ts). */
function withThumbs(set: SavedSet): SavedSet {
  const thumbs = liveThumbs(loadVotes());
  if (!thumbs.size) return set;
  return {
    ...set,
    tracks: set.tracks.map((t, i) => {
      const thumb = i > 0 ? thumbs.get(`${canonicalNavidromeId(set.tracks[i - 1].id)}>${canonicalNavidromeId(t.id)}`) : undefined;
      return thumb ? { ...t, thumb } : t;
    }),
  };
}

/** Copy a set to the server (#392), fire and forget: the browser's copy is the one the Lab reads. */
export function uploadSet(set: SavedSet) {
  if (typeof window === 'undefined') return;
  void fetch(ENDPOINT, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(withThumbs(set)) }).catch(() => {});
}

let synced = false;
/** Once per page load: copy every set this browser kept (sets played before the copying existed too). */
export function syncSets() {
  if (synced) return;
  synced = true;
  for (const s of loadSets()) uploadSet(s);
}

export function deleteSet(id: string): SavedSet[] {
  const sets = loadSets().filter((s) => s.id !== id);
  write(sets);
  return sets;
}

const fmt = (s: number) => {
  const v = Math.max(0, Math.round(s));
  const h = Math.floor(v / 3600);
  const m = Math.floor((v % 3600) / 60);
  const sec = String(v % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

/** "0:00   1. Artist – Title" per line: the same format as the AIDJ mix sidecars. */
export function tracklistText(set: SavedSet): string {
  return set.tracks.map((t, i) => `${fmt(t.at).padStart(5)}  ${String(i + 1).padStart(2)}. ${t.artist} – ${t.title}`).join('\n');
}

export const setTime = fmt;

/** "Thu, Oct 29, 9:04 PM": how a set is named in the list, its playlist and its replay */
export const setWhen = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * The recipe to replay a track's entry with. Sets saved before recipes were kept give back their
 * transition kind and length (the rest is planned fresh).
 */
export function replayRecipe(t: SavedTrack): Recipe | undefined {
  if (t.recipe) return t.recipe;
  if (t.kind === 'chain' || t.kind === 'swap') return { kind: t.kind, bars: t.bars };
  return undefined;
}


/** Where a stopped replay of `set` got to (#569): continue there. */
export interface Continuation {
  /** index in `set.tracks` of the song that was playing when the replay stopped */
  from: number;
  /** that song's bar it came in at in the replay, so it starts where it was mixed in */
  fromBar?: number;
  /** the replay that got there */
  via: string;
}

/**
 * The newest replay of `set` that stopped before its end, and where in `set` it got to. A replay names
 * its set (replayOf); one saved before that existed counts when it opened with the same song and
 * played only `set`'s songs, in `set`'s order. A replay that reached the last song has nothing to continue.
 */
export function continuation(set: SavedSet, sets: SavedSet[]): Continuation | null {
  const started = Date.parse(set.startedAt) || 0;
  const replays = sets
    .filter((s) => s.id !== set.id && (Date.parse(s.startedAt) || 0) > started && s.tracks.length > 0)
    .sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
  for (const r of replays) {
    if (r.replayOf ? r.replayOf !== set.id : r.tracks[0].id !== set.tracks[0]?.id) continue;
    // walk the replay through the set: each song found after the one before it. A continued replay can
    // run past the set's end into auto-lock's own picks: those are skipped.
    let at = -1;
    let inOrder = true;
    for (const t of r.tracks) {
      const j = set.tracks.findIndex((o, k) => k > at && o.id === t.id);
      if (j < 0) inOrder = false;
      else at = j;
    }
    if (!r.replayOf && (!inOrder || r.tracks.length < 2)) continue;
    if (at < 0) continue;
    // the newest replay decides: if it finished, there's nothing to continue
    if (at >= set.tracks.length - 1) return null;
    const last = r.tracks[r.tracks.length - 1];
    const fromBar = last.id === set.tracks[at].id && last.cues && Number.isFinite(last.cues.cueB) ? last.cues.cueB : undefined;
    return { from: at, fromBar, via: r.id };
  }
  return null;
}
