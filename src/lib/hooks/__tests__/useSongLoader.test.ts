// @vitest-environment jsdom
/**
 * A song that doesn't load. An <audio> only says "error": is it the song, or this browser (signed out, no
 * connection)? Seen live on 2026-12-23: a browser that was signed out removed every song from the queue.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { useAudioStore } from '@/lib/stores/audio';
import { resetHandoffState } from '@/lib/services/playback-handoff';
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
let deck: HTMLAudioElement & { readyState: number };
let loaded: string[];

function mount() {
  const ref = <T,>(current: T) => ({ current });
  const currentSongIdRef = ref<string | null>(null);
  let paused = true, src = '';
  deck = Object.assign(new EventTarget(), {
    readyState: 0, currentTime: 0, duration: 200, error: { code: 4 },
    getAttribute: () => src, load: () => {}, pause: () => { paused = true; }, play: async () => { paused = false; },
  }) as unknown as typeof deck;
  Object.defineProperty(deck, 'src', { get: () => src, set: (v: string) => { src = v; } });
  Object.defineProperty(deck, 'paused', { get: () => paused });
  loaded = [];
  const options = {
    getActiveDeck: () => deck, setActiveDeck: () => true, clearCrossfade: () => {}, setIsLoading: () => {},
    loadSong: (x: Song | null) => {
      if (!x) return;
      currentSongIdRef.current = x.id; deck.src = x.url; deck.readyState = 0; deck.currentTime = 0; loaded.push(x.id);
      S().setCurrentTime(0);
      setTimeout(() => {
        if (plays(x.id)) { deck.readyState = 4; deck.dispatchEvent(new Event('canplay')); } else deck.dispatchEvent(new Event('error'));
      }, 100);
    },
    crossfadeInProgressRef: ref(false), crossfadeJustCompletedRef: ref(false), deckARef: ref(null), deckBRef: ref(null), activeDeckRef: ref<'A' | 'B'>('A'),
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

  it('that the server has and this browser cannot play: passed over too', async () => {
    plays = (id) => id !== 'b';
    mount(); await wait(); await wait();
    expect(ids()).toEqual(['a', 'c']);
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
