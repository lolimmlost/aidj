/**
 * The five ways songs are asked for, side by side: the AI DJ's drip and refill (monitorQueueForAIDJ), More like this,
 * seeding and Autoplay. They differ in small ways, and these tests say in which: written from what the store did
 * before the AI DJ had its own files (2026-12-23), so also what looks like a mistake is in here, marked (?) in
 * ai-dj-rules.ts. When one of those is put right, change it here too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { toast } from '@/lib/toast';
import { useAudioStore, type AudioState } from '../audio';
import { usePreferencesStore, type RecommendationSettings } from '../preferences';

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const NOW = Date.parse('2026-12-23T20:00:00Z');
const HOUR = 3_600_000;
const song = (id: string, more: Partial<Song> = {}): Song => ({ id, name: id, title: id, artist: `Artist ${id}`, albumId: 'al', duration: 200, track: 1, url: `/s/${id}`, ...more }) as Song;
/** s5, s6 … s9: range(5, 9). */
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `s${from + i}`);
const S = () => useAudioStore.getState();
const ids = () => S().playlist.map((x) => x.id);

const WAYS = {
  drip: () => S().monitorQueueForAIDJ(),
  refill: () => S().monitorQueueForAIDJ({ minAhead: 15 }), // 14 songs ahead: few enough then
  nudge: () => S().nudgeMoreLikeThis(),
  seed: () => S().seedQueueWithRecommendations(),
  autoplay: () => {
    useAudioStore.setState({ playlist: S().playlist.slice(0, 26) }); // only on the last song
    return S().triggerAutoplayQueueing();
  },
};
type Way = keyof typeof WAYS;
const ALL = Object.keys(WAYS) as Way[];

let asked: Array<Record<string, unknown>>;
let sent: RequestInit[];
/** What the server answers. */
let answer: (body: Record<string, unknown>) => Response | Promise<Response>;
/** Songs, as the server sends them: with why, and what was sent as skipAutoRefresh. */
const found = (songs: object[], more: object = {}) => (body: Record<string, unknown>) =>
  new Response(JSON.stringify({ recommendations: songs, skipAutoRefresh: body.skipAutoRefresh || false, source: 'lastfm', artistFatigueCooldowns: {}, ...more }));
const toasts = () => (['error', 'warning', 'info', 'success'] as const)
  .flatMap((kind) => vi.mocked(toast[kind]).mock.calls.map(([title, more]) => [kind, title, (more as { description?: string } | undefined)?.description]));
const settings = (s: Partial<RecommendationSettings>) => {
  const p = usePreferencesStore.getState().preferences;
  usePreferencesStore.setState({ preferences: { ...p, recommendationSettings: { ...p.recommendationSettings, ...s } } });
};
/** Something happens while the server looks. */
const meanwhile = (what: () => void, then: (body: Record<string, unknown>) => Response) => (body: Record<string, unknown>) => { what(); return then(body); };

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  asked = []; sent = [];
  answer = found([song('new')]);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== '/api/ai-dj/recommendations') return new Response('{}');
    const body = JSON.parse(String(init?.body));
    asked.push(body); sent.push(init!);
    return answer(body);
  }));
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
  settings({
    aiEnabled: true, aiDJEnabled: true, aiDJQueueThreshold: 2, aiDJBatchSize: 4, aiDJDripInterval: 3, aiDJSeedQueueEnabled: true, aiDJSeedDensity: 2,
    moreLikeThisCount: 6, moreLikeThisSpread: 10, djMatchingEnabled: false, djMatchingMinScore: 0.7, useFeedbackForPersonalization: true,
  });
  useAudioStore.setState({
    // s0 to s39, s25 playing
    playlist: range(0, 39).map((id) => song(id)), currentSongIndex: 25, isPlaying: true, repeatMode: 'off', remoteDevice: null, startSeq: 1,
    aiDJEnabled: true, aiDJIsLoading: false, aiDJSeeding: false, aiDJError: null, aiDJNext: null, aiDJLastQueueTime: 0, aiDJUserActionInProgress: false,
    songsPlayedSinceLastRec: 3, aiDJConsecutiveSkips: 0, recentlyPlayedIds: ['p1', 'p2', 's24'], userQueuedSongIds: { s26: 'next' },
    aiDJRecentlyRecommended: [
      { songId: 'r1', timestamp: NOW - HOUR, artist: 'One' }, { songId: 'r3', timestamp: NOW - 3 * HOUR, artist: 'Three' },
      { songId: 'r7', timestamp: NOW - 7 * HOUR, artist: 'Seven' }, { songId: 'r9', timestamp: NOW - 9 * HOUR, artist: 'Nine' },
    ],
    aiDJArtistBatchCounts: new Map([['one', { count: 2, lastQueued: NOW - HOUR }], ['three', { count: 1, lastQueued: NOW - 3 * HOUR }]]),
    aiDJArtistFatigueCooldowns: new Map([['tired', NOW + HOUR], ['rested', NOW - 1]]),
    aiDJSessionGenreCounts: { house: 2 }, aiDJRecommendationReasons: { s1: 'older' },
    aiQueuedSongIds: new Set(['a1']), aiDripSongIds: new Set(['a1']), nudgedSongIds: new Set(['n1']), autoplayQueuedSongIds: new Set(['auto1']),
    autoplayEnabled: true, autoplayIsLoading: false, autoplayLastQueueTime: 0,
  });
});
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks();
});

describe('what the server is asked', () => {
  const context = () => ({ recentQueue: range(20, 24).map((id) => song(id)), fullPlaylist: range(0, 39).map((id) => song(id)), sessionGenreCounts: { house: 2 } });
  const theAIDJ = () => ({
    ...context(),
    currentSong: song('s25'), currentSongIndex: 25, useFeedbackForPersonalization: true, djMatchingEnabled: false, djMatchingMinScore: 0.7,
    excludeSongIds: ['r1', 'r3', ...range(0, 39), 'p1', 'p2'], // the whole queue: none of it comes a second time
    excludeArtists: ['one', 'three', 'seven', 'tired', ...range(26, 35).map((id) => `artist ${id}`)],
    artistBatchCounts: { one: 2, three: 1 }, genreExploration: 50,
  });

  it('a drip', async () => {
    await WAYS.drip();
    expect(asked).toEqual([{ ...theAIDJ(), batchSize: 1, skipAutoRefresh: true, useProfileBased: true }]);
  });

  it('a refill', async () => {
    await WAYS.refill();
    expect(asked).toEqual([{ ...theAIDJ(), batchSize: 4, skipAutoRefresh: false, useProfileBased: false }]);
  });

  it('More like this', async () => {
    await WAYS.nudge();
    expect(asked).toEqual([{
      ...context(),
      currentSong: song('s25'), batchSize: 6, skipAutoRefresh: true, djMatchingEnabled: false, djMatchingMinScore: 0.7,
      excludeSongIds: ['r1', ...range(0, 39), 'p1', 'p2'], queueSongIds: range(0, 39),
    }]);
  });

  it('seeding: one request for every fifth song ahead', async () => {
    await WAYS.seed();
    expect(asked).toEqual(['s26', 's31', 's36'].map((id) => ({
      currentSong: song(id), batchSize: 1, skipAutoRefresh: true, djMatchingEnabled: false, djMatchingMinScore: 0.7,
      excludeSongIds: ['r1', ...range(15, 38), 'p1', 'p2'], // not s39, the last one
    })));
  });

  it('Autoplay', async () => {
    await WAYS.autoplay();
    expect(asked).toEqual([{
      currentSong: song('s25'), batchSize: 4, skipAutoRefresh: false, djMatchingEnabled: false, djMatchingMinScore: 0.7,
      excludeSongIds: [...range(5, 25), 'auto1'],
    }]);
  });

  it('only seeding has a time limit', async () => {
    const limited: Way[] = [];
    for (const way of ALL) {
      sent = [];
      useAudioStore.setState({ aiDJLastQueueTime: 0, songsPlayedSinceLastRec: 3, aiQueuedSongIds: new Set(), playlist: range(0, 39).map((id) => song(id)) });
      await WAYS[way]();
      expect(sent.length).toBeGreaterThan(0);
      for (const init of sent) expect(init).toMatchObject({ method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' } });
      if (sent.every((init) => init.signal)) limited.push(way);
    }
    expect(limited).toEqual(['seed']);
  });

  it('settings that were never saved', async () => {
    settings({ aiDJBatchSize: undefined, moreLikeThisCount: undefined, djMatchingEnabled: undefined, djMatchingMinScore: undefined });
    const counts: Partial<Record<Way, unknown>> = {};
    for (const way of ALL) {
      asked = [];
      useAudioStore.setState({ aiDJLastQueueTime: 0, songsPlayedSinceLastRec: 3, aiQueuedSongIds: new Set(), playlist: range(0, 39).map((id) => song(id)) });
      await WAYS[way]();
      expect(asked[0]).toMatchObject({ djMatchingEnabled: true, djMatchingMinScore: 0.5 });
      counts[way] = asked[0].batchSize;
    }
    expect(counts).toEqual({ drip: 1, refill: 3, nudge: 5, seed: 1, autoplay: 5 });
  });

  it('the rest an artist gets is over by then: it is forgotten', async () => {
    answer = found([]);
    await WAYS.drip();
    expect([...S().aiDJArtistFatigueCooldowns.keys()]).toEqual(['tired']);
  });
});

describe('what becomes of the songs', () => {
  const picks = [song('x', { artist: 'One' }), song('s30'), { ...song('y', { artist: 'New' }), reason: 'Similar to Artist s25' }];
  const cooldowns = { artistFatigueCooldowns: { New: NOW + 2 * HOUR, Old: NOW - 1, Odd: 'soon' } };
  /** What is kept of them, besides the queue. */
  const kept = () => {
    const s = S();
    return {
      ai: [...s.aiQueuedSongIds], drip: [...s.aiDripSongIds], nudged: [...s.nudgedSongIds], autoplay: [...s.autoplayQueuedSongIds],
      reasons: s.aiDJRecommendationReasons,
      remembered: s.aiDJRecentlyRecommended.map((r) => [r.songId, (r.timestamp - NOW) / 1000, r.artist]),
      perArtist: Object.fromEntries([...s.aiDJArtistBatchCounts].map(([a, c]) => [a, [c.count, (c.lastQueued - NOW) / 1000]])),
      resting: [...s.aiDJArtistFatigueCooldowns.keys()],
      pause: s.aiDJLastQueueTime && (s.aiDJLastQueueTime - NOW) / 1000, autoplayPause: s.autoplayLastQueueTime && (s.autoplayLastQueueTime - NOW) / 1000,
      played: s.songsPlayedSinceLastRec, playing: [s.currentSongIndex, s.isPlaying], error: s.aiDJError, busy: [s.aiDJIsLoading, s.aiDJSeeding, s.autoplayIsLoading],
    };
  };
  const untouched = () => ({
    ai: ['a1'], drip: ['a1'], nudged: ['n1'], autoplay: ['auto1'], reasons: { s1: 'older' },
    remembered: [['r1', -3600, 'One'], ['r3', -3 * 3600, 'Three'], ['r7', -7 * 3600, 'Seven'], ['r9', -9 * 3600, 'Nine']],
    perArtist: { one: [2, -3600], three: [1, -3 * 3600] }, resting: ['tired', 'rested'], pause: 0, autoplayPause: 0, played: 3, playing: [25, true], error: null, busy: [false, false, false],
  });
  const lately = [['r1', -3600, 'One'], ['r3', -3 * 3600, 'Three'], ['r7', -7 * 3600, 'Seven']];
  const queue = () => range(0, 39);
  /** It takes the server 2 s. */
  const after2s = async (way: Way, songs: object[] = picks) => {
    answer = async (body) => { await new Promise((r) => setTimeout(r, 2000)); return found(songs, cooldowns)(body); };
    const done = WAYS[way]();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
  };

  it('a drip: behind the songs you chose to play next, and none twice', async () => {
    await after2s('drip');
    expect(ids()).toEqual([...range(0, 26), 'x', 'y', ...range(27, 39)]);
    expect(kept()).toEqual({
      ...untouched(), ai: ['a1', 'x', 'y'], drip: ['a1', 'x', 'y'],
      reasons: { s1: 'older', x: 'AI DJ recommendation', y: 'Similar to Artist s25' },
      remembered: [...lately, ['x', 0, 'One'], ['y', 0, 'New']], // from when it was asked
      perArtist: { one: [3, 0], new: [1, 0] }, resting: ['tired', 'new'], pause: 0, played: 0,
    });
    expect(S().aiDJLastQueueTime).toBe(NOW);
    expect(toasts()).toEqual([]);
  });

  it('a refill: at the end, and none twice', async () => {
    await after2s('refill');
    expect(ids()).toEqual([...queue(), 'x', 'y']);
    expect(kept()).toEqual({
      ...untouched(), ai: ['a1', 'x', 'y'],
      reasons: { s1: 'older', x: 'AI DJ recommendation', y: 'Similar to Artist s25' },
      remembered: [...lately, ['x', 0, 'One'], ['y', 0, 'New']],
      perArtist: { one: [3, 0], new: [1, 0] }, resting: ['tired', 'new'], pause: 0, played: 0,
    });
    expect(S().aiDJLastQueueTime).toBe(NOW);
    expect(toasts()).toEqual([['success', '✨ AI DJ added 2 songs to your queue', undefined]]);
  });

  it.each<Way>(['drip', 'refill'])('a %s: you added the only song it finds meanwhile. That is no error, and no pause', async (way) => {
    answer = meanwhile(() => useAudioStore.setState({ playlist: [...S().playlist, song('x')] }), found([song('x')], cooldowns));
    await WAYS[way]();
    expect(ids()).toEqual([...queue(), 'x']);
    expect(kept()).toEqual({ ...untouched(), resting: ['tired'] });
    expect(toasts()).toEqual([]);
  });

  it('More like this: here and there in the next songs, and none twice', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    await after2s('nudge');
    expect(ids()).toEqual([...range(0, 26), 'x', ...range(27, 30), 'y', ...range(31, 39)]);
    expect(kept()).toEqual({
      ...untouched(), ai: ['a1', 'x', 'y'], nudged: ['n1', 'x', 'y'],
      remembered: [...lately, ['x', 2, 'One'], ['y', 2, 'New']], pause: 2, // from when it was answered
    });
    expect(toasts()).toEqual([['success', '✨ Added 2 similar songs', 'Blended into queue based on "Artist s25"']]);
  });

  it('seeding: each right after the song it was found for, and none twice', async () => {
    answer = async (body) => {
      await new Promise((r) => setTimeout(r, 2000));
      return found([{ s26: picks[0], s31: picks[1], s36: picks[2] }[(body.currentSong as Song).id]!, song('second')], cooldowns)(body);
    };
    const done = WAYS.seed();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(ids()).toEqual([...range(0, 26), 'x', ...range(27, 36), 'y', ...range(37, 39)]);
    expect(kept()).toEqual({ ...untouched(), ai: ['a1', 'x', 'y'], remembered: [...untouched().remembered, ['x', 2, 'One'], ['y', 2, 'New']] });
    expect(toasts()).toEqual([['success', '🌱 Seeded 2 AI recommendations', 'Recommendations have been scattered throughout your queue']]);
  });

  it('Autoplay: at the end, with a mark of its own', async () => {
    await after2s('autoplay');
    expect(ids()).toEqual([...range(0, 25), 'x', 's30', 'y']);
    expect(kept()).toEqual({ ...untouched(), autoplay: ['auto1', 'x', 's30', 'y'], autoplayPause: 2 });
    expect(toasts()).toEqual([['success', '🎶 Autoplay added 3 songs', undefined]]);
  });

  it('the same song twice in one answer is added once', async () => {
    const twice: Partial<Record<Way, number>> = {};
    for (const way of ALL) {
      useAudioStore.setState({ aiDJLastQueueTime: 0, songsPlayedSinceLastRec: 3, aiQueuedSongIds: new Set(), playlist: range(0, 39).map((id) => song(id)) });
      answer = found([song('new'), song('new')]);
      await WAYS[way]();
      twice[way] = ids().filter((id) => id === 'new').length;
    }
    expect(twice).toEqual({ drip: 1, refill: 1, nudge: 1, seed: 1, autoplay: 1 });
  });

  it('one song is a song', async () => {
    const said: unknown[] = [];
    for (const way of ALL) {
      vi.clearAllMocks();
      useAudioStore.setState({ aiDJLastQueueTime: 0, songsPlayedSinceLastRec: 3, aiQueuedSongIds: new Set(), playlist: range(0, 39).map((id) => song(id)) });
      answer = found([song('new')]);
      await WAYS[way]();
      said.push(toasts()[0]?.[1]);
    }
    expect(said).toEqual([undefined, '✨ AI DJ added 1 song to your queue', '✨ Added 1 similar songs', '🌱 Seeded 1 AI recommendations', '🎶 Autoplay added 1 song']);
  });
});

describe('when nothing comes of it', () => {
  const after = (way: Way) => ({ way, toasts: toasts(), error: S().aiDJError, busy: S().aiDJIsLoading || S().aiDJSeeding || S().autoplayIsLoading, queue: ids().length });
  const length = (way: Way) => (way === 'autoplay' ? 26 : 40);

  it.each<[Way, unknown[], string | null]>([
    ['drip', ['error', 'AI DJ Error', 'No recommendations available'], 'No recommendations available'],
    ['refill', ['error', 'AI DJ Error', 'No recommendations available'], 'No recommendations available'],
    ['nudge', ['info', 'No similar songs found', 'Couldn\'t find more songs like "Artist s25"'], 'No similar songs found'],
    ['seed', ['info', 'No recommendations found', 'Try adding different songs to your queue'], null],
    ['autoplay', [], null],
  ])('%s: nothing found', async (way, said, error) => {
    answer = found([]);
    await WAYS[way]();
    expect(after(way)).toEqual({ way, toasts: said.length ? [said] : [], error, busy: false, queue: length(way) });
    expect([S().aiDJLastQueueTime, S().autoplayLastQueueTime, S().songsPlayedSinceLastRec]).toEqual([0, 0, 3]);
  });

  const title: Record<Way, string> = { drip: 'AI DJ Error', refill: 'AI DJ Error', nudge: 'Nudge failed', seed: 'No recommendations found', autoplay: 'Autoplay Error' };
  it.each<[string, () => Response, Record<Exclude<Way, 'seed'>, string>]>([
    ['the server says why', () => new Response(JSON.stringify({ message: 'Last.fm is down' }), { status: 500 }),
      { drip: 'Last.fm is down', refill: 'Last.fm is down', nudge: 'Last.fm is down', autoplay: 'Last.fm is down' }],
    ['it says nothing', () => new Response('<html>', { status: 502 }), {
      drip: 'Failed to fetch AI DJ recommendations (502)', refill: 'Failed to fetch AI DJ recommendations (502)',
      nudge: 'Failed to get similar songs (502)', autoplay: 'Failed to fetch autoplay recommendations (502)',
    }],
    ['no connection', () => { throw new TypeError('Failed to fetch'); },
      { drip: 'Failed to fetch', refill: 'Failed to fetch', nudge: 'Failed to fetch', autoplay: 'Failed to fetch' }],
    ['no songs in the answer', () => new Response('{}'), {
      drip: "Cannot read properties of undefined (reading 'length')", refill: "Cannot read properties of undefined (reading 'length')",
      nudge: "Cannot read properties of undefined (reading 'length')", autoplay: "Cannot read properties of undefined (reading 'length')",
    }],
  ])('%s', async (_what, response, text) => {
    for (const way of ALL) {
      vi.clearAllMocks();
      useAudioStore.setState({ aiDJError: null, playlist: range(0, 39).map((id) => song(id)) });
      answer = response;
      await WAYS[way]();
      expect(after(way)).toEqual(way === 'seed'
        // Each song fails by itself: all of them is nothing found.
        ? { way, toasts: [['info', title.seed, 'Try adding different songs to your queue']], error: null, busy: false, queue: 40 }
        : { way, toasts: [['error', title[way], text[way]]], error: way === 'autoplay' ? null : text[way], busy: false, queue: length(way) });
    }
  });

  it('only the AI DJ itself can be asked again from the toast', async () => {
    const retry: Partial<Record<Way, boolean>> = {};
    for (const way of ALL) {
      vi.clearAllMocks();
      useAudioStore.setState({ playlist: range(0, 39).map((id) => song(id)) });
      answer = () => new Response('', { status: 500 });
      await WAYS[way]();
      const action = (vi.mocked(toast.error).mock.calls[0]?.[1] as { action?: { label: string; onClick: () => void } } | undefined)?.action;
      retry[way] = action?.label === 'Retry';
      if (way === 'drip') {
        answer = found([song('new')]);
        action!.onClick();
        expect(S().aiDJError).toBeNull();
        await vi.advanceTimersByTimeAsync(0);
        expect(ids()[27]).toBe('new');
        useAudioStore.setState({ aiDJLastQueueTime: 0, songsPlayedSinceLastRec: 3 });
      }
    }
    expect(retry).toEqual({ drip: true, refill: true, nudge: false, seed: false, autoplay: false });
  });

  it('one of the songs of a seeding fails: the others are added', async () => {
    answer = (body) => ((body.currentSong as Song).id === 's31' ? new Response('', { status: 500 }) : found([song(`like-${(body.currentSong as Song).id}`)])(body));
    await WAYS.seed();
    expect(ids().filter((id) => id.startsWith('like'))).toEqual(['like-s26', 'like-s36']);
  });
});

describe('the queue changes while the server looks', () => {
  /** What was added, and what is said about it. */
  const outcome = async (what: () => void, busyAfter: Way[] = []) => {
    const out: Partial<Record<Way, [string, string | undefined]>> = {};
    for (const way of ALL) {
      vi.clearAllMocks();
      useAudioStore.setState({
        playlist: range(0, 39).map((id) => song(id)), currentSongIndex: 25, isPlaying: true, aiDJEnabled: true, aiDJLastQueueTime: 0, autoplayLastQueueTime: 0, songsPlayedSinceLastRec: 3,
        aiQueuedSongIds: new Set(), userQueuedSongIds: {},
      });
      let done = false;
      answer = meanwhile(() => { if (!done) what(); done = true; }, (body) => found([song(`like-${(body.currentSong as Song).id}`)])(body));
      vi.spyOn(Math, 'random').mockReturnValue(0);
      await WAYS[way]();
      const at = ids().findIndex((id) => id.startsWith('like'));
      out[way] = [at < 0 ? '-' : `${ids()[at]} after ${ids()[at - 1] ?? 'nothing'}, ${ids().length} songs`, toasts()[0]?.[1] as string | undefined];
      expect([way, S().aiDJIsLoading, S().aiDJSeeding, S().autoplayIsLoading]).toEqual([way, busyAfter.includes(way), false, false]);
      await vi.advanceTimersByTimeAsync(0);
    }
    return out;
  };

  it('the next song plays', async () => {
    expect(await outcome(() => useAudioStore.setState({ currentSongIndex: 26 }))).toEqual({
      drip: ['like-s25 after s26, 41 songs', undefined],
      refill: ['like-s25 after s39, 41 songs', '✨ AI DJ added 1 song to your queue'],
      nudge: ['like-s25 after s26, 41 songs', '✨ Added 1 similar songs'],
      seed: ['like-s31 after s31, 42 songs', '🌱 Seeded 2 AI recommendations'], // s26 isn't ahead any more
      autoplay: ['like-s25 after s25, 27 songs', '🎶 Autoplay added 1 song'],
    });
  });

  it('a long new list is started', async () => {
    expect(await outcome(() => S().setPlaylist(range(100, 160).map((id) => song(id))))).toEqual({
      drip: ['-', undefined],
      refill: ['-', undefined],
      nudge: ['-', 'No songs added'],
      seed: ['-', undefined],
      autoplay: ['like-s25 after s25, 27 songs', '🎶 Autoplay added 1 song'], // the old list is back
    });
  });

  it('a short new list is started', async () => {
    expect(await outcome(() => S().setPlaylist(['n1', 'n2'].map((id) => song(id))), ['drip', 'refill'])).toEqual({
      drip: ['-', undefined],
      refill: ['-', undefined], // it is asked again, for this one: audio-ai-dj-refill.test.ts
      nudge: ['-', 'No songs added'],
      seed: ['-', undefined],
      autoplay: ['like-s25 after s25, 27 songs', '🎶 Autoplay added 1 song'],
    });
  });

  it('the queue is emptied', async () => {
    const played: Array<string | undefined> = [];
    const stop = useAudioStore.subscribe((s) => { if (s.isPlaying && s.playlist.length < 26) played.push(s.playlist[s.currentSongIndex]?.id); });
    expect(await outcome(() => S().clearPlaylist())).toEqual({
      drip: ['-', undefined],
      refill: ['-', undefined],
      nudge: ['-', 'No songs added'],
      seed: ['-', undefined],
      autoplay: ['like-s25 after s25, 27 songs', '🎶 Autoplay added 1 song'],
    });
    stop();
    expect(played).toEqual([]); // no music starts by itself
  });

  it('the AI DJ is switched off', async () => {
    expect(await outcome(() => useAudioStore.setState({ aiDJEnabled: false }))).toEqual({
      drip: ['-', undefined],
      refill: ['-', undefined],
      nudge: ['like-s25 after s25, 41 songs', '✨ Added 1 similar songs'], // you asked for those
      seed: ['-', undefined],
      autoplay: ['like-s25 after s25, 27 songs', '🎶 Autoplay added 1 song'],
    });
  });

  it.each<Partial<RecommendationSettings>>([{ aiDJEnabled: false }, { aiEnabled: false }])('it is switched off in the settings: %o', async (off) => {
    for (const way of ['drip', 'refill'] as const) {
      settings({ aiEnabled: true, aiDJEnabled: true });
      answer = meanwhile(() => settings(off), found([song('new')]));
      await WAYS[way]();
      expect([way, ids(), toasts(), S().aiDJIsLoading]).toEqual([way, range(0, 39), [], false]);
    }
  });

  it('More like this finds only songs that are queued by then', async () => {
    answer = meanwhile(() => S().addToQueueEnd([song('new')]), found([song('new')]));
    await WAYS.nudge();
    expect(ids()).toEqual([...range(0, 39), 'new']);
    expect(toasts()).toEqual([['info', 'No songs added', 'They are already in your queue']]);
  });
});

describe('which may ask, and when', () => {
  /** The ways that do ask with this changed. */
  const asking = async (change: Partial<AudioState>, prefs: Partial<RecommendationSettings>) => {
    const out: Way[] = [];
    for (const way of ALL) {
      asked = [];
      settings({ aiEnabled: true, aiDJEnabled: true, aiDJSeedQueueEnabled: true });
      useAudioStore.setState({
        playlist: range(0, 39).map((id) => song(id)), currentSongIndex: 25, isPlaying: true, remoteDevice: null, aiDJEnabled: true, autoplayEnabled: true, aiDJIsLoading: false, aiDJSeeding: false,
        autoplayIsLoading: false, aiDJLastQueueTime: 0, autoplayLastQueueTime: 0, songsPlayedSinceLastRec: 3, aiQueuedSongIds: new Set(), aiDJUserActionInProgress: false,
      });
      useAudioStore.setState(change);
      settings(prefs);
      await WAYS[way]();
      if (asked.length) out.push(way);
    }
    return out;
  };

  it.each<[string, Way[], Partial<AudioState>, Partial<RecommendationSettings>]>([
    ['as set up here', ALL, {}, {}],
    ['the AI DJ off', ['nudge', 'seed', 'autoplay'], { aiDJEnabled: false }, {}],
    ['the AI DJ off in the settings', ['nudge', 'seed', 'autoplay'], {}, { aiDJEnabled: false }],
    ['AI off in the settings', ['nudge', 'seed', 'autoplay'], {}, { aiEnabled: false }],
    ['seeding off in the settings', ['drip', 'refill', 'nudge', 'autoplay'], {}, { aiDJSeedQueueEnabled: false }],
    ['Autoplay off', ['drip', 'refill', 'nudge', 'seed'], { autoplayEnabled: false }, {}],
    ['another device plays', ['nudge', 'seed', 'autoplay'], { isPlaying: false, remoteDevice: { deviceId: 'pc', deviceName: 'Computer', isPlaying: true } as never }, {}],
    ['the AI DJ or More like this is looking', ['seed', 'autoplay'], { aiDJIsLoading: true }, {}],
    ['it is seeding', ['drip', 'refill', 'nudge', 'autoplay'], { aiDJSeeding: true }, {}],
    ['Autoplay is looking', ['drip', 'refill', 'nudge', 'seed'], { autoplayIsLoading: true }, {}],
    ['you are adding songs', ['nudge', 'seed', 'autoplay'], { aiDJUserActionInProgress: true }, {}],
    ['songs were added 9 s ago', ['nudge', 'seed'], { aiDJLastQueueTime: NOW - 9000, autoplayLastQueueTime: NOW - 9000 }, {}],
    ['songs were added 11 s ago', ['drip', 'refill', 'nudge', 'seed'], { aiDJLastQueueTime: NOW - 11_000, autoplayLastQueueTime: NOW - 11_000 }, {}],
    ['songs were added 31 s ago', ALL, { aiDJLastQueueTime: NOW - 31_000, autoplayLastQueueTime: NOW - 31_000 }, {}],
    ['nothing plays', [], { currentSongIndex: 40 }, {}],
  ])('%s', async (_name, ways, change, prefs) => {
    expect(await asking(change, prefs)).toEqual(ways);
  });
});

describe('a song the AI DJ picked is left', () => {
  /** Next at `pos` of 200 s, for the song playing. */
  const leave = (pos: number, picked: boolean) => {
    const told: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { if (url === '/api/recommendations/feedback') told.push(JSON.parse(String(init?.body))); return new Response('{}'); }));
    useAudioStore.setState({
      playlist: range(0, 39).map((id) => song(id, { genre: 'House' })), currentSongIndex: 25, aiDJEnabled: false, aiQueuedSongIds: new Set(picked ? ['s25'] : []), aiDJConsecutiveSkips: 2, skipCounts: {},
      lastKnownPosition: pos, lastKnownDuration: 200, aiDJSessionGenreCounts: { house: 2 },
    });
    S().nextSong(true);
    return { told, skips: S().aiDJConsecutiveSkips, genres: S().aiDJSessionGenreCounts, count: S().skipCounts };
  };
  const about = { songId: 's25', songArtistTitle: 'Artist s25 - s25' };

  it('skipped: a thumbs-down, and one more in a row', () => {
    expect(leave(20, true)).toEqual({ told: [{ ...about, feedbackType: 'thumbs_down', source: 'ai_dj_skip' }], skips: 3, genres: { house: 2 }, count: { s25: 1 } });
  });

  it('heard: a thumbs-up, its genre counts, and the skips start again', () => {
    expect(leave(170, true)).toEqual({ told: [{ ...about, feedbackType: 'thumbs_up', source: 'ai_dj_listen_through' }], skips: 0, genres: { house: 3 }, count: {} });
  });

  it('something in between, or a song of yours: nothing is said', () => {
    expect(leave(100, true)).toEqual({ told: [], skips: 2, genres: { house: 2 }, count: {} });
    expect(leave(20, false)).toEqual({ told: [], skips: 2, genres: { house: 2 }, count: { s25: 1 } });
    expect(leave(170, false)).toEqual({ told: [], skips: 2, genres: { house: 2 }, count: {} });
  });

  it('More like this is a thumbs-up too, and goes on without it', async () => {
    const told: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== '/api/recommendations/feedback') return found([song('new')])({});
      told.push(JSON.parse(String(init?.body)));
      throw new TypeError('Failed to fetch');
    }));
    await WAYS.nudge();
    expect(told).toEqual([{ ...about, feedbackType: 'thumbs_up', source: 'nudge' }]);
    expect(ids()).toContain('new');
  });
});
