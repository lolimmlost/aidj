import type { Song } from '@/lib/types/song';
import { NUDGE_DEFAULTS, placeNudgePicks } from '@/lib/utils/nudge-placement';
import type { AudioState, UserQueued } from './audio';
import { stillResting } from './ai-dj-request';
import { RULES, type Way } from './ai-dj-rules';

const HOUR = 3_600_000;

type Queue = Pick<AudioState, 'playlist' | 'currentSongIndex'>;

/** How many songs come after the one playing. */
export const songsAhead = (q: Queue): number => q.playlist.length - q.currentSongIndex - 1;

/** Where an AI DJ drip pick goes: right after the current song, behind any songs you
 *  chose to play next (Play now / Play next), so your pick still plays first. */
export function dripInsertIndex(playlist: { id: string }[], current: number, user: Record<string, UserQueued>): number {
  let i = current + 1;
  while (i < playlist.length && (user[playlist[i].id] === 'next' || user[playlist[i].id] === 'now')) i++;
  return i;
}

type AskedAs = Queue & Pick<AudioState, 'aiDJEnabled'>;
const gone = (q: Queue, song: Song) => !q.playlist.some((x) => x.id === song.id);

/**
 * Why the songs aren't added any more, or null. The queue was `then` when they were asked for, for `song`, and is
 * `live` now. `few`: a refill is for a queue with no more songs ahead than that.
 */
const TOO_LATE: Record<Way, (then: AskedAs, live: AskedAs, song: Song, few: number) => string | null> = {
  drip: (then, live, song) => (live.playlist !== then.playlist && gone(live, song) ? 'new list' : null),
  // At the end of a long list started meanwhile nobody would hear them. (?) A short one gets them, though they are for the list before.
  refill: (then, live, _song, few) => (live.playlist !== then.playlist && songsAhead(live) > few ? 'queue no longer low' : null),
  nudge: (_then, live, song) => (gone(live, song) ? 'new list' : null),
  // Seed now works with the AI DJ off. (?) Only here: a drip or a refill still comes after you switch it off.
  seed: (then, live) => (then.aiDJEnabled && !live.aiDJEnabled ? 'switched off' : null),
  autoplay: () => null,
};
export const tooLate = (way: Way, then: AskedAs, live: AskedAs, song: Song, few = 0): string | null => TOO_LATE[way](then, live, song, few);

/** A song as the server sends it, with why. */
type Found = Song & { reason?: string };

interface Adding {
  /** The time they are noted down with: the pause and the hours count from it. */
  now: number;
  /** More like this: over how many songs they are mixed in. */
  spread?: number;
  /** Seeding: the song each was found for, by id. */
  seedOf?: Map<string, string>;
  /** Artists heard too often, and until when they rest. */
  resting?: Record<string, unknown>;
}

/** The queue with `songs` in it, and those that did get in. */
function place(way: Way, live: AudioState, songs: Found[], { spread, seedOf }: Adding): { playlist: Song[]; added: Found[] } {
  const { playlist, currentSongIndex: current } = live;
  switch (RULES.place[way]) {
    case 'next': {
      const at = dripInsertIndex(playlist, current, live.userQueuedSongIds);
      return { playlist: [...playlist.slice(0, at), ...songs, ...playlist.slice(at)], added: songs };
    }
    case 'end':
      return { playlist: [...playlist, ...songs], added: songs };
    case 'blend': {
      const mixed = [...songs].sort(() => Math.random() - 0.5);
      return { playlist: placeNudgePicks(playlist, current, mixed, spread ?? NUDGE_DEFAULTS.spread), added: mixed };
    }
    case 'after seed': {
      const out = [...playlist];
      const added = songs.filter((song) => {
        const at = out.findIndex((x, i) => i > current && x.id === seedOf?.get(song.id));
        if (at >= 0) out.splice(at + 1, 0, song);
        return at >= 0; // else its song has played or is gone
      });
      return { playlist: out, added };
    }
  }
}

/** What the store keeps of the songs that were added, for the queue's labels and for what is asked next. */
function note(way: Way, live: AudioState, added: Found[], { now, resting }: Adding): Partial<AudioState> {
  const out: Partial<AudioState> = {};
  const ids = added.map((x) => x.id);
  for (const tag of RULES.tags[way]) out[tag] = new Set([...live[tag], ...ids]);

  if (RULES.remembered[way]) {
    const all = [...live.aiDJRecentlyRecommended, ...added.map((x) => ({ songId: x.id, timestamp: now, artist: x.artist }))];
    out.aiDJRecentlyRecommended = RULES.forgets[way] ? all.filter((r) => now - r.timestamp < 8 * HOUR) : all;
  }
  if (RULES.reasons[way]) {
    out.aiDJRecommendationReasons = { ...live.aiDJRecommendationReasons, ...Object.fromEntries(added.map((x) => [x.id, x.reason || 'AI DJ recommendation'])) };
  }
  if (RULES.perArtist[way]) {
    const counts = new Map(live.aiDJArtistBatchCounts);
    for (const { artist } of added) {
      if (!artist) continue;
      const key = artist.toLowerCase();
      counts.set(key, { count: (counts.get(key)?.count ?? 0) + 1, lastQueued: now });
    }
    out.aiDJArtistBatchCounts = new Map([...counts].filter(([, c]) => now - c.lastQueued <= 2 * HOUR));

    const until = stillResting(live.aiDJArtistFatigueCooldowns, now);
    for (const [artist, end] of Object.entries(resting ?? {})) if (typeof end === 'number' && end > now) until.set(artist.toLowerCase(), end);
    out.aiDJArtistFatigueCooldowns = until;
  }
  const pause = RULES.pause[way];
  if (pause) out[pause] = now;
  if (RULES.resetsDrip[way]) out.songsPlayedSinceLastRec = 0;
  return out;
}

/**
 * Adds the songs that were found to the queue as it is in `live`: what the store has to change for it, and the songs
 * that got in. How the five ways differ is in RULES.
 */
export function addSongs(way: Way, live: AudioState, found: Found[], how: Adding): { change: Partial<AudioState> & Pick<AudioState, 'playlist'>; added: Song[] } {
  const queued = new Set(live.playlist.map((x) => x.id));
  const { playlist, added } = place(way, live, RULES.notTwice[way] ? found.filter((x) => !queued.has(x.id)) : found, how);
  const emptied = live.playlist.length === 0 || live.currentSongIndex === -1;
  return {
    added,
    change: { playlist, ...note(way, live, added, how), ...(emptied && RULES.startsMusic[way] ? { currentSongIndex: 0, isPlaying: true } : {}) },
  };
}
