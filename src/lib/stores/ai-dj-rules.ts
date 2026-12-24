import type { Song } from '@/lib/types/song';
import { NUDGE_DEFAULTS } from '@/lib/utils/nudge-placement';
import type { RecommendationSettings } from './preferences';

/**
 * The five ways songs are asked for:
 * - drip: by the AI DJ itself, one every few songs you play. It plays next.
 * - refill: by the AI DJ itself, when few songs are left. They go at the end.
 * - nudge: More like this.
 * - seed: one each for a few of the songs ahead, as the AI DJ is switched on (a setting) or with Seed now.
 * - autoplay: Autoplay, on the last song. Nothing in the app calls it.
 */
export type Way = 'drip' | 'refill' | 'nudge' | 'seed' | 'autoplay';

/** Where songs go: after the one playing (and your Play next ones), at the end, here and there in the next few, or each after the song it was found for. */
export type Place = 'next' | 'end' | 'blend' | 'after seed';
/** Who added a song: its label in the queue. The AI DJ's are its own to learn from when you skip them. */
export type Tag = 'aiQueuedSongIds' | 'aiDripSongIds' | 'nudgedSongIds' | 'autoplayQueuedSongIds';
export type BusyFlag = 'aiDJIsLoading' | 'aiDJSeeding' | 'autoplayIsLoading';

interface Nothing {
  /** Kept as the AI DJ's error. */
  error?: string;
  toast?: { kind: 'error' | 'info'; title: string; text: (song: Song) => string };
}
interface Failed {
  title: string;
  /** When the error has no text. */
  text: string;
  /** Kept as the AI DJ's error. */
  isAIDJError: boolean;
  /** The toast has a button to ask again. */
  retry: boolean;
  /** Its line in the AI DJ's log. */
  log?: string;
}

const per = <T>(drip: T, refill: T, nudge: T, seed: T, autoplay: T): Record<Way, T> => ({ drip, refill, nudge, seed, autoplay });
const ALL = Infinity;

const NOTHING: Nothing = { error: 'No recommendations available', toast: { kind: 'error', title: 'AI DJ Error', text: () => 'No recommendations available' } };
const FAILED: Failed = { title: 'AI DJ Error', text: 'AI DJ failed to generate recommendations', isAIDJError: true, retry: true, log: 'failed' };
const status = (text: string) => (code: number) => `${text} (${code})`;

/**
 * What the five do differently, one row each. The rest is the same code for all: ai-dj-request.ts asks,
 * ai-dj-answer.ts adds the songs. When each may ask is in its action (ai-dj-actions.ts).
 *
 * They were separate copies until 2026-12-23. A row with (?) looks like an oversight rather than a choice: it is as
 * it was until somebody decides.
 */
export const RULES = {
  // What the server is asked                  drip       refill     nudge      seed       autoplay
  /** How many songs. */
  count: per<(s: RecommendationSettings) => number>(
    () => 1, (s) => s.aiDJBatchSize ?? 3, (s) => s.moreLikeThisCount ?? NUDGE_DEFAULTS.count, () => 1, (s) => s.aiDJBatchSize || 5),
  /** Songs of the queue it may not pick: so many before the one playing, */
  queueBefore: per(                            20,        20,        ALL,       10,        20),
  /** and so many after it. (?) A song further ahead can be picked, and is in the queue twice then. */
  queueAhead: per(                             4,         4,         ALL,       ALL,       4),
  /** Among them the very last of the queue. (?) Seeding can pick that one, and then adds nothing for it. */
  queueLast: per(                              true,      true,      true,      false,     true),
  /** Nor what was picked in the last so many hours. (?) */
  pickedHours: per(                            4,         4,         2,         2,         0),
  /** Nor the last 200 songs played here. */
  played: per(                                 true,      true,      true,      true,      false),
  /** Nor what Autoplay added. */
  autoplayed: per(                             false,     false,     false,     false,     true),
  /** The songs around it and the session's genres go along, so a song without a genre still gets picks in the session's style. (?) Not when seeding. */
  context: per(                                true,      true,      true,      false,     false),
  /** The whole queue's ids go along. Without them the server goes by the context, else by what it may not pick. */
  queueIds: per(                               false,     false,     true,      false,     false),
  /** Other artists than lately and than those up next, and how far from your genres it may go. */
  variety: per(                                true,      true,      false,     false,     false),
  /** From your profile, which needs no Last.fm. Undefined: isn't said. */
  fromProfile: per<boolean | undefined>(       true,      false,     undefined, undefined, undefined),
  /** The index and useFeedbackForPersonalization go along. The server reads neither. */
  unread: per(                                 true,      true,      false,     false,     false),
  /** Sent as skipAutoRefresh, and the server sends it back. The toast of a refill goes by that. */
  quiet: per(                                  true,      false,     true,      true,      false),
  /** Given up after so many ms; 0: never. (?) A request that hangs keeps its busy flag up. */
  timeLimit: per(                              0,         0,         0,         15_000,    0),

  // When the server refuses
  /** Its own text is shown, if it sent one. */
  serverText: per(                             true,      true,      true,      false,     true),
  /** Else this. */
  statusText: per(
    status('Failed to fetch AI DJ recommendations'), status('Failed to fetch AI DJ recommendations'), status('Failed to get similar songs'),
    (code: number) => `HTTP ${code}`, status('Failed to fetch autoplay recommendations')),
  /** (?) A 409 counts as an answer. The feedback route sends that, not this one, and reading it a second time fails. */
  takes409: per(                               true,      true,      false,     false,     false),

  // What becomes of the songs                 drip       refill     nudge      seed       autoplay
  /** Those in the queue by then are left out. (?) The AI DJ's own aren't. */
  notTwice: per(                               false,     false,     true,      true,      false),
  place: per<Place>(                           'next',    'end',     'blend',   'after seed', 'end'),
  tags: per<Tag[]>(
    ['aiQueuedSongIds', 'aiDripSongIds'], ['aiQueuedSongIds'], ['aiQueuedSongIds', 'nudgedSongIds'], ['aiQueuedSongIds'], ['autoplayQueuedSongIds']),
  /** Not picked again for some hours (pickedHours). */
  remembered: per(                             true,      true,      true,      true,      false),
  /** What is older than 8 hours is forgotten then. */
  forgets: per(                                true,      true,      true,      false,     false),
  /** Why this song, as the queue shows it. (?) The server says it for all of them. */
  reasons: per(                                true,      true,      false,     false,     false),
  /** Counted per artist, and artists heard too often get a rest. */
  perArtist: per(                              true,      true,      false,     false,     false),
  /** The time of the last ones, which starts a pause. Seeding must not hold up the AI DJ. */
  pause: per<'aiDJLastQueueTime' | 'autoplayLastQueueTime' | null>(
    'aiDJLastQueueTime', 'aiDJLastQueueTime', 'aiDJLastQueueTime', null, 'autoplayLastQueueTime'),
  /** The next drip is a few songs away again. */
  resetsDrip: per(                             true,      true,      false,     false,     false),
  /** (?) In a queue you emptied meanwhile they start to play. */
  startsMusic: per(                            true,      true,      false,     false,     false),

  // What it says
  /** In the console. */
  name: per('🎵 AI DJ', '🎵 AI DJ', '🎵 Nudge', '🌱 Seed Queue', '🎶 Autoplay'),
  busy: per<BusyFlag>('aiDJIsLoading', 'aiDJIsLoading', 'aiDJIsLoading', 'aiDJSeeding', 'autoplayIsLoading'),
  /** Nothing was found. (?) For a drip, silent otherwise, that is a red error. */
  nothing: per<Nothing>(
    NOTHING, NOTHING,
    { error: 'No similar songs found', toast: { kind: 'info', title: 'No similar songs found', text: (song) => `Couldn't find more songs like "${song.artist}"` } },
    { toast: { kind: 'info', title: 'No recommendations found', text: () => 'Try adding different songs to your queue' } },
    {}),
  failed: per<Failed>(
    FAILED, FAILED,
    { title: 'Nudge failed', text: 'Failed to get similar songs', isAIDJError: true, retry: false },
    { title: 'Queue seeding failed', text: 'Failed to seed queue', isAIDJError: true, retry: false, log: 'seeding failed' },
    { title: 'Autoplay Error', text: 'Autoplay failed', isAIDJError: false, retry: false }),
};
