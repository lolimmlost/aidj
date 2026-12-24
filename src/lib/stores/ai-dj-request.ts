import type { Song } from '@/lib/types/song';
import type { AudioState } from './audio';
import { RULES, type Way } from './ai-dj-rules';
import type { RecommendationSettings } from './preferences';

const HOUR = 3_600_000;

/** What /api/ai-dj/recommendations is sent. What is undefined isn't. */
export interface AIDJRequest {
  /** The one to find songs for. */
  currentSong: Song;
  batchSize: number;
  excludeSongIds: string[];
  skipAutoRefresh: boolean;
  djMatchingEnabled: boolean;
  djMatchingMinScore: number;
  useProfileBased?: boolean;
  recentQueue?: Song[];
  fullPlaylist?: Song[];
  sessionGenreCounts?: Record<string, number>;
  queueSongIds?: string[];
  excludeArtists?: string[];
  artistBatchCounts?: Record<string, number>;
  genreExploration?: number;
  currentSongIndex?: number;
  useFeedbackForPersonalization?: boolean;
}

/** What it answers. */
export interface AIDJAnswer {
  recommendations: Array<Song & { reason?: string }>;
  /** What was sent as that. */
  skipAutoRefresh?: boolean;
  /** Artists heard too often lately, and until when they rest. */
  artistFatigueCooldowns?: Record<string, unknown>;
}

/** What of the store a request is made from. */
type Asked = Pick<AudioState, 'playlist' | 'currentSongIndex' | 'recentlyPlayedIds' | 'autoplayQueuedSongIds' | 'aiDJRecentlyRecommended'
  | 'aiDJArtistBatchCounts' | 'aiDJArtistFatigueCooldowns' | 'aiDJSessionGenreCounts'>;
/** The exploration is in the database, but no screen sets it. */
type Settings = RecommendationSettings & { aiDJGenreExploration?: number };

/** The artists heard too often that still rest. */
export const stillResting = (until: Map<string, number>, now: number): Map<string, number> => new Map([...until].filter(([, end]) => end > now));

/** Songs the server may not pick. */
function songsToAvoid(way: Way, s: Asked, now: number): string[] {
  const from = Math.max(0, s.currentSongIndex - RULES.queueBefore[way]);
  const to = Math.min(s.playlist.length - (RULES.queueLast[way] ? 0 : 1), s.currentSongIndex + 1 + RULES.queueAhead[way]);
  const hours = RULES.pickedHours[way];
  return [...new Set([
    ...(hours ? s.aiDJRecentlyRecommended.filter((r) => now - r.timestamp < hours * HOUR).map((r) => r.songId) : []),
    ...s.playlist.slice(from, to).map((x) => x.id),
    ...(RULES.played[way] ? s.recentlyPlayedIds ?? [] : []),
    ...(RULES.autoplayed[way] ? s.autoplayQueuedSongIds : []),
  ])];
}

/** Artists it may not pick: those of the last 8 hours, those that rest, and those of the next 10 songs. (It leaves out the ones you blocked itself.) */
function artistsToAvoid(s: Asked, now: number): string[] {
  const lower = (songs: Array<{ artist?: string }>) => songs.flatMap(({ artist }) => (artist ? [artist.toLowerCase()] : []));
  return [...new Set([
    ...lower(s.aiDJRecentlyRecommended.filter((r) => now - r.timestamp < 8 * HOUR)),
    ...stillResting(s.aiDJArtistFatigueCooldowns, now).keys(),
    ...lower(s.playlist.slice(s.currentSongIndex + 1, s.currentSongIndex + 11)),
  ])];
}

/** The request for songs like `song`, from the store as `s`. How the five ways differ is in RULES. */
export function buildRequest(way: Way, s: Asked, settings: Settings, song: Song, now: number): AIDJRequest {
  const at = s.currentSongIndex;
  return {
    currentSong: song,
    batchSize: RULES.count[way](settings),
    excludeSongIds: songsToAvoid(way, s, now),
    skipAutoRefresh: RULES.quiet[way],
    // Matching by tempo, energy and key
    djMatchingEnabled: settings.djMatchingEnabled ?? true,
    djMatchingMinScore: settings.djMatchingMinScore ?? 0.5,
    useProfileBased: RULES.fromProfile[way],
    ...(RULES.context[way] ? {
      recentQueue: s.playlist.slice(Math.max(0, at - 5), at),
      fullPlaylist: s.playlist,
      sessionGenreCounts: s.aiDJSessionGenreCounts,
    } : {}),
    ...(RULES.queueIds[way] ? { queueSongIds: s.playlist.map((x) => x.id) } : {}),
    ...(RULES.variety[way] ? {
      excludeArtists: artistsToAvoid(s, now),
      artistBatchCounts: Object.fromEntries([...s.aiDJArtistBatchCounts].map(([artist, { count }]) => [artist, count])),
      genreExploration: settings.aiDJGenreExploration ?? 50,
    } : {}),
    ...(RULES.unread[way] ? { currentSongIndex: at, useFeedbackForPersonalization: settings.useFeedbackForPersonalization } : {}),
  };
}

/** Asks the server. Throws when it can't be reached or refuses. */
export async function askForSongs(way: Way, request: AIDJRequest): Promise<AIDJAnswer> {
  const limit = RULES.timeLimit[way];
  const response = await fetch('/api/ai-dj/recommendations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    signal: limit ? AbortSignal.timeout?.(limit) : undefined, // missing before iOS 16: no limit there
    body: JSON.stringify(request),
  });
  if (response.status === 409 && RULES.takes409[way]) {
    await response.json().catch(() => {});
    console.log('✓ Feedback already exists, continuing with recommendations');
  } else if (!response.ok) {
    const said = RULES.serverText[way] ? await response.json().catch(() => ({})) : {};
    throw new Error(said.message || RULES.statusText[way](response.status));
  }
  return response.json();
}
