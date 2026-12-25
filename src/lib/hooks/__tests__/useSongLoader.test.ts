// @vitest-environment jsdom
/**
 * A song that doesn't load. An <audio> only says "error": is it the song, or this browser (signed out, no
 * connection)? Seen live on 2026-12-23: a browser that was signed out removed every song from the queue.
 * And one that loads slowly (#422).
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { useAudioStore } from '@/lib/stores/audio';
import { requestHandoffSeek, resetHandoffState } from '@/lib/services/playback-handoff';
import { noteDownload } from '@/lib/utils/deck-download';
import { toast } from '@/lib/toast';
import { useSongLoader } from '../useSongLoader';

vi.mock('@/lib/services/navidrome', () => ({ scrobbleSong: vi.fn(async () => true) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() } }));

const song = (id: string) => ({ id, name: id, title: id, artist: 'A', albumId: '', duration: 200, track: 0, url: `/api/navidrome/stream/${id}` }) as unknown as Song;
const S = () => useAudioStore.getState();
const ids = () => S().playlist.map((x) => x.id);
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

/** What the server says to one byte of a song: a status, or null for no answer. */
let answers: (id: string) => Response | null;
/** The songs this browser's <audio> can play. */
let plays: (id: string) => boolean;
/** How long a song takes to get there, in ms. Bytes keep coming until then. */
let takes: (id: string) => number;
let deck: HTMLAudioElement & { readyState: number };
let loaded: string[];
/** Play is disabled while this is true. */
let busy: boolean;

function mount() {
  const ref = <T,>(current: T) => ({ current });
  const currentSongIdRef = ref<string | null>(null);
  let paused = true, src = '';
  deck = Object.assign(new EventTarget(), {
    readyState: 0, networkState: 2, currentTime: 0, duration: 200, error: null as { code: number } | null,
    getAttribute: () => src, load: () => {}, pause: () => { paused = true; }, play: async () => { paused = false; },
  }) as unknown as typeof deck;
  Object.defineProperty(deck, 'src', { get: () => src, set: (v: string) => { src = v; } });
  Object.defineProperty(deck, 'paused', { get: () => paused });
  loaded = [];
  const options = {
    getActiveDeck: () => deck, setActiveDeck: () => true, clearCrossfade: () => {}, setIsLoading: (v: boolean) => { busy = v; },
    loadSong: (x: Song | null) => {
      if (!x) return;
      currentSongIdRef.current = x.id; deck.src = x.url; deck.readyState = 0; deck.currentTime = 0; loaded.push(x.id);
      S().setCurrentTime(0);
      Object.assign(deck, { error: null, networkState: 2 });
      const bytes = setInterval(() => noteDownload({ type: 'progress', currentTarget: deck }), 400);
      setTimeout(() => {
        clearInterval(bytes);
        if (deck.src !== x.url) return;
        if (plays(x.id)) { deck.readyState = 4; deck.dispatchEvent(new Event('canplay')); } else { Object.assign(deck, { error: { code: 4 }, networkState: 3 }); deck.dispatchEvent(new Event('error')); }
      }, takes(x.id));
    },
    crossfadeInProgressRef: ref(false), crossfadeJustCompletedRef: ref(false), deckARef: ref(deck), deckBRef: ref(null), activeDeckRef: ref<'A' | 'B'>('A'),
    lastProgressTimeRef: ref(0), lastProgressValueRef: ref(0), currentSongIdRef, playbackSnapshotRef: ref({ currentTime: 0, duration: 0, songId: null }),
    hasScrobbledRef: ref(false), scrobbleThresholdReachedRef: ref(false), canPlayHandlerRef: ref(null), errorHandlerRef: ref(null),
    ensureGraphInitializedRef: ref(() => {}), consecutiveFailuresRef: ref(0),
  };
  return renderHook(() => {
    const { playlist, currentSongIndex, setIsPlaying, setCurrentTime } = useAudioStore();
    useSongLoader({ ...options, playlist, currentSongIndex, setIsPlaying, setCurrentTime } as never);
  });
}
const wait = async (ms = 150) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await settle(); };

beforeEach(() => {
  vi.useFakeTimers();
  answers = () => new Response('x', { status: 206 });
  plays = () => true;
  takes = () => 100;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const a = answers(String(url).split('/').pop()!);
    if (!a) throw new TypeError('Failed to fetch');
    return a;
  }));
  resetHandoffState();
  vi.clearAllMocks();
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
  useAudioStore.setState({ playlist: ['a', 'b', 'c'].map(song), currentSongIndex: 1, isPlaying: true, currentTime: 0, remoteDevice: null, _rehydratedCurrentTime: 0 });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a song that does not load', () => {
  it('while it should play, and the file is gone: passed over, and the next one plays', async () => {
    plays = (id) => id !== 'b';
    answers = () => new Response('Stream failed: 200 - no such file', { status: 502, headers: { 'Content-Type': 'text/plain' } });
    mount(); await wait(); await wait();
    expect(ids()).toEqual(['a', 'c']);
    expect(loaded).toEqual(['b', 'c']);
    expect(deck.paused).toBe(false);
  });

  it('that the server has: its connection broke off, so it is loaded once more, at its place', async () => {
    let tries = 0;
    plays = () => ++tries > 1;
    mount(); act(() => S().setCurrentTime(42)); await wait(); await wait();
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(loaded).toEqual(['b', 'b']);
    expect(deck.currentTime).toBe(42);
    expect(deck.paused).toBe(false);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('that the server has and this browser cannot play: passed over after that, and it stays in the queue', async () => {
    plays = (id) => id !== 'b';
    mount(); await wait(); await wait(); await wait();
    expect(loaded).toEqual(['b', 'b', 'c']);
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(S().currentSongIndex).toBe(2);
    expect(deck.paused).toBe(false);
  });

  it('that starts and breaks off at the same place each time: no loop of new tries', async () => {
    mount(); await wait();
    const breakOff = async () => { act(() => S().setCurrentTime(60)); Object.assign(deck, { currentTime: 60, error: { code: 3 }, networkState: 3 }); deck.dispatchEvent(new Event('error')); await settle(); await wait(); };
    await breakOff();
    expect(loaded).toEqual(['b', 'b']);
    await breakOff();
    expect(loaded).toEqual(['b', 'b', 'c']);
    expect(ids()).toEqual(['a', 'b', 'c']);
  });

  it.each([
    ['signed out', () => new Response('{"error":"Unauthorized"}', { status: 401 }), /signed out/],
    ['no connection', () => null, /reach the server/],
    ['the server is starting again', () => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }), /reach the server/],
  ])('because of this browser (%s): the queue stays, it stops and says why', async (_why, answer, says) => {
    plays = () => false;
    answers = answer;
    mount(); await wait(); await wait(500);
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(S().currentSongIndex).toBe(1);
    expect(S().isPlaying).toBe(false);
    expect(loaded).toEqual(['b']);
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(says)]);
    // Back again: Play loads it once more.
    plays = () => true;
    act(() => S().setIsPlaying(true)); await wait();
    expect(loaded).toEqual(['b', 'b']);
    expect(deck.paused).toBe(false);
  });

  it('and the server does not answer at all: it stops and says so after 10 s, and the queue stays', async () => {
    plays = () => false;
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: RequestInit) => new Promise((_ok, fail) => signal!.addEventListener('abort', () => fail(signal!.reason)))));
    mount(); await wait(); await wait(9_000);
    expect(S().isPlaying).toBe(true);
    await wait(2_000);
    expect(S().isPlaying).toBe(false);
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/reach the server/)]);
  });

  it('while paused: nothing is removed, asked or said; Play loads it again, at its place', async () => {
    plays = () => false;
    useAudioStore.setState({ isPlaying: false });
    mount(); await wait(); await wait(500);
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(fetch).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    plays = () => true;
    act(() => { S().setCurrentTime(42); S().setIsPlaying(true); }); await wait();
    expect(loaded).toEqual(['b', 'b']);
    expect(deck.currentTime).toBe(42);
    expect(deck.paused).toBe(false);
  });

  it('and another one was picked before that is known: that one is left alone', async () => {
    plays = (id) => id !== 'b';
    let answer = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { answer = () => r(new Response('', { status: 404 })); })));
    mount(); await wait();
    act(() => useAudioStore.setState({ currentSongIndex: 2 }));
    answer(); await wait();
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(S().currentSongIndex).toBe(2);
  });
});

describe('a song on a slow connection (#422)', () => {
  it('is waited for after 10 s, and plays when it is there', async () => {
    takes = () => 45_000;
    mount(); await wait(44_000);
    expect(loaded).toEqual(['b']);
    expect(vi.mocked(toast.warning).mock.calls).toEqual([[expect.stringMatching(/taking a while/)]]);
    expect(S().isPlaying).toBe(true);
    expect(deck.paused).toBe(true);
    await wait(1_500);
    expect(deck.paused).toBe(false);
  });

  it('and so are the next ones: three in a row are no reason to pause', async () => {
    takes = () => 15_000;
    mount(); await wait(16_000);
    for (const at of [2, 0]) { act(() => useAudioStore.setState({ currentSongIndex: at })); await wait(16_000); }
    expect(loaded).toEqual(['b', 'c', 'a']);
    expect(S().isPlaying).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('is not started over when the queue changes meanwhile, also with a saved place', async () => {
    takes = () => 45_000;
    mount(); act(() => S().setCurrentTime(90)); await wait(5_000);
    const load = vi.spyOn(deck, 'load');
    act(() => S().addToQueueEnd([song('d')])); await wait(1_000);
    expect(load).not.toHaveBeenCalled();
    expect(loaded).toEqual(['b']);
    expect(busy).toBe(true);
    await wait(5_000); // 11 s after the start
    expect(busy).toBe(false);
  });

  it('starts at its place, also when that takes longer than a handover from another device is good for', async () => {
    takes = () => 45_000;
    requestHandoffSeek({ songId: 'b', positionSec: 73 });
    mount(); await wait(46_000);
    expect(deck.currentTime).toBe(73);
    expect(deck.paused).toBe(false);
  });

  it('but not at the place of a handover from long before', async () => {
    requestHandoffSeek({ songId: 'b', positionSec: 73 });
    await wait(30_000);
    mount(); await wait();
    expect(deck.currentTime).toBe(0);
  });

  it('but when nothing comes, it says so after 10 s, and pauses after the third', async () => {
    mount(); await wait();
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as never); // no bytes
    takes = () => 1e9;
    for (const at of [2, 0, 1]) { act(() => useAudioStore.setState({ currentSongIndex: at })); await wait(10_500); }
    expect(vi.mocked(toast.error).mock.calls).toEqual([[expect.stringMatching(/slow to respond/)]]);
    expect(S().isPlaying).toBe(false);
  });
});
