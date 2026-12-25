/**
 * The end of a short queue with the AI DJ on. Seen live on 2026-12-23: a list of one song waited 27 s for the
 * AI DJ, and Next on the last song did nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { useAudioStore } from '../audio';
import { usePreferencesStore } from '../preferences';

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const song = (id: string): Song => ({ id, name: id, title: id, artist: `artist ${id}`, albumId: 'al', duration: 200, track: 1, url: `/s/${id}` }) as Song;
const S = () => useAudioStore.getState();
const ids = () => S().playlist.map((x) => x.id);
const playing = () => S().playlist[S().currentSongIndex]?.id;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let asked: number;
/** The songs it was asked for. */
let askedFor: string[];
/** What the AI DJ finds, and how long it takes. */
let finds: () => string[], takes: number;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-23T19:38:00Z') });
  asked = 0; askedFor = []; takes = 1500;
  let n = 0;
  finds = () => [1, 2, 3].map(() => `ai${++n}`);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (!String(url).includes('ai-dj/recommendations')) return new Response('{}');
    asked++; askedFor.push(JSON.parse(String(init?.body)).currentSong.id);
    await new Promise((r) => setTimeout(r, takes));
    return new Response(JSON.stringify({ recommendations: finds().map(song), skipAutoRefresh: true }));
  }));
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
  const p = usePreferencesStore.getState().preferences;
  usePreferencesStore.setState({ preferences: { ...p, recommendationSettings: { ...p.recommendationSettings, aiEnabled: true, aiDJEnabled: true, aiDJQueueThreshold: 2, aiDJBatchSize: 3 } } });
  useAudioStore.setState({
    playlist: [song('rumination')], currentSongIndex: 0, isPlaying: true, repeatMode: 'off', remoteDevice: null, aiDJEnabled: true, aiDJIsLoading: false, aiDJNext: null,
    aiDJLastQueueTime: 0, aiDJUserActionInProgress: false, songsPlayedSinceLastRec: 0, aiQueuedSongIds: new Set(), aiDJRecentlyRecommended: [],
  });
});
afterEach(async () => { await pass(60_000); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('asking the AI DJ', () => {
  it('with nothing left to play it is asked at once, also right after an earlier list', async () => {
    useAudioStore.setState({ aiDJLastQueueTime: Date.now() - 7000 });
    void S().monitorQueueForAIDJ({ minAhead: 8 });
    await pass(1600);
    expect(ids()).toEqual(['rumination', 'ai1', 'ai2', 'ai3']);
  });

  it('with something left it waits its 10 s, and then asks by itself', async () => {
    useAudioStore.setState({ playlist: ['a', 'b'].map(song), aiDJLastQueueTime: Date.now() - 7000 });
    void S().monitorQueueForAIDJ({ minAhead: 8 });
    await pass(2500);
    expect(asked).toBe(0);
    await pass(2200);
    expect([asked, ids().length]).toEqual([1, 5]);
  });

  it('asked while you were adding songs: once more when you are done', async () => {
    useAudioStore.setState({ aiDJUserActionInProgress: true });
    void S().monitorQueueForAIDJ({ minAhead: 8 });
    setTimeout(() => useAudioStore.setState({ aiDJUserActionInProgress: false }), 2000);
    await pass(1900);
    expect(asked).toBe(0);
    await pass(3000);
    expect(ids()).toEqual(['rumination', 'ai1', 'ai2', 'ai3']);
  });

  it('but not when you added enough yourself', async () => {
    useAudioStore.setState({ aiDJUserActionInProgress: true });
    void S().monitorQueueForAIDJ();
    useAudioStore.setState({ playlist: ['a', 'b', 'c', 'd', 'e'].map(song), aiDJUserActionInProgress: false });
    await pass(20_000);
    expect(asked).toBe(0);
  });

  it('only the device that plays asks: two answers would replace each other', async () => {
    useAudioStore.setState({ isPlaying: false, remoteDevice: { deviceId: 'pc', deviceName: 'Computer', isPlaying: true } as never });
    void S().monitorQueueForAIDJ({ minAhead: 8 });
    await pass(20_000);
    expect(asked).toBe(0);
  });
});

describe('the last song', () => {
  it('Next: it plays on until the AI DJ has found songs, and then goes to the first', async () => {
    S().nextSong(true);
    expect([playing(), S().isPlaying]).toEqual(['rumination', true]);
    await pass(1600);
    expect([playing(), S().isPlaying]).toEqual(['ai1', true]);
    expect(ids()).toEqual(['rumination', 'ai1', 'ai2', 'ai3']);
  });

  it('Next pressed again and again meanwhile is one Next', async () => {
    void S().monitorQueueForAIDJ();
    for (let i = 0; i < 4; i++) { S().nextSong(true); await pass(200); }
    await pass(1600);
    expect([asked, playing()]).toEqual([1, 'ai1']);
  });

  it('it ended before the AI DJ had answered: the music goes on, it does not stop', async () => {
    S().nextSong();
    await pass(1600);
    expect([playing(), S().isPlaying]).toEqual(['ai1', true]);
  });

  it('nothing found: after Next it plays on, at its end it stops', async () => {
    finds = () => [];
    S().nextSong(true); await pass(1600);
    expect([playing(), S().isPlaying]).toEqual(['rumination', true]);
    S().nextSong(); await pass(1600);
    expect([playing(), S().isPlaying]).toEqual(['rumination', false]);
  });

  it('no answer: the same', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    S().nextSong(true); await pass(100);
    expect([playing(), S().isPlaying]).toEqual(['rumination', true]);
    S().nextSong(); await pass(100);
    expect(S().isPlaying).toBe(false);
  });

  it('the answer comes much later, to a phone that was locked meanwhile: no music starts by itself', async () => {
    for (const next of [true, false]) {
      useAudioStore.setState({ playlist: [song('rumination')], currentSongIndex: 0, isPlaying: true, aiDJLastQueueTime: 0 });
      S().nextSong(next); await pass(500);
      vi.setSystemTime(Date.now() + 3_600_000);
      await pass(1100);
      expect([playing(), S().isPlaying, ids().length]).toEqual(['rumination', next, 4]); // after Next it was still playing
    }
  });

  it('something else is started before the answer: that is not skipped, not even the same song again', async () => {
    S().nextSong(true); await pass(500);
    S().playSong('rumination', [song('rumination')]);
    await pass(1600);
    expect(playing()).toBe('rumination');
    S().nextSong(true); await pass(500);
    S().playSong('x', ['x', 'y'].map(song));
    await pass(5000);
    expect(playing()).toBe('x');
  });

  it('songs you add meanwhile are what comes next', async () => {
    S().nextSong(true); await pass(500);
    S().addToQueueEnd([song('mine')]);
    await pass(1600);
    expect(playing()).toBe('mine');
  });

  it('it is switched off before it has answered: nothing comes, and at the end the music stops', async () => {
    S().nextSong(); await pass(500);
    useAudioStore.setState({ aiDJEnabled: false });
    await pass(1600);
    expect([ids(), S().isPlaying, S().aiDJNext, S().aiDJIsLoading]).toEqual([['rumination'], false, null, false]);
  });

  it('AI DJ off, or repeat: as before', async () => {
    useAudioStore.setState({ aiDJEnabled: false });
    S().nextSong(true);
    expect([playing(), S().isPlaying]).toEqual(['rumination', false]);
    useAudioStore.setState({ aiDJEnabled: true, isPlaying: true, repeatMode: 'all', playlist: ['a', 'b'].map(song), currentSongIndex: 1 });
    S().nextSong(true);
    expect([playing(), S().isPlaying]).toEqual(['a', true]);
  });
});

/** It looks for songs like the ones you had, and by then you play something else. */
describe('another list is started while the AI DJ looks', () => {
  it('a short one gets songs of its own, not the ones for the list before', async () => {
    void S().monitorQueueForAIDJ(); await pass(500);
    S().playSong('x', ['x', 'y'].map(song));
    finds = () => ['for-x'];
    await pass(1100);
    expect([ids(), asked]).toEqual([['x', 'y'], 2]);
    await pass(1600);
    expect([ids(), askedFor, playing(), S().isPlaying]).toEqual([['x', 'y', 'for-x'], ['rumination', 'x'], 'x', true]);
  });

  it('on the iPhone, which wants more songs ahead, also a longer one', async () => {
    void S().monitorQueueForAIDJ({ minAhead: 8 }); await pass(500);
    S().playSong('a', [...'abcde'].map(song));
    await pass(3200);
    expect([askedFor, ids().length]).toEqual([['rumination', 'a'], 8]);
  });

  it('it is one song, and over before that answer: the music goes on with its own', async () => {
    for (const next of [true, false]) {
      askedFor = [];
      useAudioStore.setState({ playlist: [song('rumination')], currentSongIndex: 0, isPlaying: true, aiDJLastQueueTime: 0 });
      void S().monitorQueueForAIDJ(); await pass(500);
      S().playSong('x', [song('x')]); await pass(500);
      S().nextSong(next); await pass(600);
      expect([playing(), S().isPlaying, askedFor]).toEqual(['x', true, ['rumination', 'x']]);
      finds = () => ['for-x', 'for-x-2'];
      await pass(1600);
      expect([playing(), S().isPlaying, ids()]).toEqual(['for-x', true, ['x', 'for-x', 'for-x-2']]);
    }
  });

  it('a long one, or none: nobody is asked again, and no music starts by itself', async () => {
    void S().monitorQueueForAIDJ(); await pass(500);
    S().playSong('a', [...'abcdefgh'].map(song));
    await pass(20_000);
    expect([asked, ids().join('')]).toEqual([1, 'abcdefgh']);
    useAudioStore.setState({ playlist: [song('rumination')], currentSongIndex: 0, isPlaying: true, aiDJLastQueueTime: 0 });
    void S().monitorQueueForAIDJ(); await pass(500);
    S().clearPlaylist();
    await pass(20_000);
    expect([asked, ids(), S().isPlaying, S().aiDJIsLoading]).toEqual([2, [], false, false]);
  });
});

describe('the last song is left while More like this looks', () => {
  const on = (aiDJEnabled: boolean) => useAudioStore.setState({ aiDJEnabled, playlist: [song('rumination')], currentSongIndex: 0, isPlaying: true, aiDJLastQueueTime: 0 });

  it.each([[true, 'ends'], [true, 'Next'], [false, 'ends'], [false, 'Next']] as const)('AI DJ on: %s, it %s: on with what it finds', async (aiDJ, how) => {
    on(aiDJ);
    void S().nudgeMoreLikeThis(); await pass(500);
    S().nextSong(how === 'Next'); await pass(500);
    expect([playing(), S().isPlaying]).toEqual(['rumination', true]);
    await pass(600);
    expect([ids().length, S().currentSongIndex, S().isPlaying, S().aiDJNext]).toEqual([4, 1, true, null]);
    expect([...S().nudgedSongIds]).toContain(playing());
  });

  it.each([['nothing', () => []], ['no answer', () => { throw new TypeError('Failed to fetch'); }]])('it finds %s: the AI DJ looks too, which it could not until then', async (_what, none) => {
    on(true);
    finds = none as () => string[];
    void S().nudgeMoreLikeThis(); await pass(500);
    S().nextSong(); await pass(1100);
    finds = () => ['ai'];
    await pass(1500);
    expect([asked, playing(), S().isPlaying]).toEqual([2, 'ai', true]);
  });

  it('it finds nothing, and the AI DJ is off: after Next it plays on, at its end it stops', async () => {
    on(false);
    finds = () => [];
    void S().nudgeMoreLikeThis(); await pass(500);
    S().nextSong(true); await pass(1600);
    expect([asked, playing(), S().isPlaying, S().aiDJNext]).toEqual([1, 'rumination', true, null]);
    void S().nudgeMoreLikeThis(); await pass(500);
    S().nextSong(); await pass(1600);
    expect([asked, playing(), S().isPlaying, S().aiDJNext]).toEqual([2, 'rumination', false, null]);
  });

  it('something else is started: that is not skipped', async () => {
    on(false);
    void S().nudgeMoreLikeThis(); await pass(500);
    S().nextSong(true); await pass(200);
    S().playSong('x', ['x', 'y'].map(song));
    await pass(5000);
    expect([playing(), ids()]).toEqual(['x', ['x', 'y']]);
  });
});
