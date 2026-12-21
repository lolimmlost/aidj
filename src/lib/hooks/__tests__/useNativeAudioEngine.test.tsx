import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// ---- fake NativeAudio plugin -------------------------------------------------
const native = vi.hoisted(() => {
  type Cb = (data: any) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
  const listeners: Record<string, Cb[]> = {};
  const calls: Array<{ name: string; arg?: unknown }> = [];
  const rec = (name: string) => (arg?: unknown) => { calls.push({ name, arg }); return Promise.resolve(); };
  return {
    listeners,
    calls,
    emit(event: string, data: unknown) { (listeners[event] ?? []).forEach((cb) => cb(data)); },
    plugin: {
      prepare: rec('prepare'),
      play: rec('play'),
      pause: rec('pause'),
      resume: rec('resume'),
      seek: rec('seek'),
      crossfadeTo: rec('crossfadeTo'),
      setQueue: rec('setQueue'),
      setNowPlayingLiked: rec('setNowPlayingLiked'),
      ackRemoteLikes: rec('ackRemoteLikes'),
      getState: vi.fn(() => Promise.resolve({})),
      addListener: (event: string, cb: Cb) => {
        (listeners[event] ??= []).push(cb);
        return Promise.resolve({ remove: async () => { listeners[event] = (listeners[event] ?? []).filter((c) => c !== cb); } });
      },
    },
  };
});
vi.mock('@/lib/mobile/native-audio', () => ({
  NativeAudio: native.plugin,
  isNativeAudioAvailable: () => true,
}));

// ---- minimal store with the same API the engine uses ----------------------------
const store = vi.hoisted(() => {
  type Song = { id: string; url: string; title: string; artist: string; duration: number };
  type S = {
    playlist: Song[]; currentSongIndex: number; isPlaying: boolean; currentTime: number; duration: number;
    crossfadeDuration: number; repeatMode: 'off' | 'all' | 'one';
    setCurrentTime: (t: number) => void; setDuration: (d: number) => void; setIsPlaying: (p: boolean) => void;
    markUserPause: () => void; nextSong: (userSkip?: boolean) => void; previousSong: () => void;
    syncIndexToActiveSong: (id?: string | null) => void;
    aiDJEnabled: boolean; aiDJIsLoading: boolean; monitorQueueForAIDJ: (opts?: { minAhead?: number }) => Promise<void>;
  };
  let state = {} as S;
  const subs = new Set<(s: S, p: S) => void>();
  const set = (patch: Partial<S>) => {
    const prev = state;
    state = { ...state, ...patch };
    subs.forEach((fn) => fn(state, prev));
  };
  const reset = (patch: Partial<S> = {}) => {
    state = {
      playlist: [], currentSongIndex: -1, isPlaying: false, currentTime: 0, duration: 0,
      crossfadeDuration: 0, repeatMode: 'off',
      setCurrentTime: (t) => set({ currentTime: t }),
      setDuration: (d) => set({ duration: d }),
      setIsPlaying: (p) => set({ isPlaying: p }),
      markUserPause: vi.fn(),
      nextSong: vi.fn(() => {
        const next = state.currentSongIndex + 1;
        if (next < state.playlist.length) set({ currentSongIndex: next });
        else if (state.repeatMode === 'all') set({ currentSongIndex: 0, isPlaying: true }); // like the real store
        else set({ isPlaying: false });
      }),
      previousSong: vi.fn(() => {
        const n = state.playlist.length;
        set({ currentSongIndex: (state.currentSongIndex - 1 + n) % n });
      }),
      syncIndexToActiveSong: vi.fn(),
      aiDJEnabled: false, aiDJIsLoading: false,
      monitorQueueForAIDJ: vi.fn(() => Promise.resolve()),
      ...patch,
    } as S;
    subs.clear();
  };
  return {
    reset, set,
    get: () => state,
    useAudioStore: Object.assign(() => state, {
      getState: () => state,
      setState: (patch: Partial<S>) => set(patch),
      subscribe: (fn: (s: S, p: S) => void) => { subs.add(fn); return () => subs.delete(fn); },
    }),
  };
});
vi.mock('@/lib/stores/audio', () => ({
  useAudioStore: store.useAudioStore,
  // the store's rule: after the songs you chose to play next
  dripInsertIndex: (pl: { id: string }[], cur: number, user: Record<string, string>) => {
    let i = cur + 1;
    while (i < pl.length && (user[pl[i].id] === 'next' || user[pl[i].id] === 'now')) i++;
    return i;
  },
}));
const prefs = vi.hoisted(() => {
  type P = { preferences: { playbackSettings: { scrobbleThreshold: number }; recommendationSettings?: Record<string, unknown> } };
  let state: P = { preferences: { playbackSettings: { scrobbleThreshold: 50 } } };
  const subs = new Set<(s: P, prev: P) => void>();
  return {
    getState: () => state,
    subscribe: (cb: (s: P, prev: P) => void) => { subs.add(cb); return () => subs.delete(cb); },
    setRec: (recommendationSettings?: Record<string, unknown>) => {
      const prev = state;
      state = { preferences: { ...prev.preferences, recommendationSettings } };
      subs.forEach((cb) => cb(state, prev));
    },
  };
});
vi.mock('@/lib/stores/preferences', () => ({
  usePreferencesStore: prefs,
}));
const navidrome = vi.hoisted(() => ({
  scrobbleSong: vi.fn(() => Promise.resolve(true)),
  scrobbleAtThreshold: vi.fn(() => Promise.resolve()),
}));
vi.mock('@/lib/services/navidrome', () => navidrome);

import {
  useNativeAudioEngine, upcomingForNative, previousForNative, watchWebAudio, toNativeTrack, songsFromNative, applyQueueCommand, trackSource,
  NATIVE_QUEUE_LENGTH, NATIVE_AI_DJ_MIN_AHEAD, NATIVE_PREVIOUS_LENGTH,
} from '../useNativeAudioEngine';

const song = (id: string, duration = 200) => ({ id, url: `/api/navidrome/stream/${id}`, title: `T${id}`, artist: 'A', duration });
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

function setup(enabled = true, extra: Record<string, unknown> = {}) {
  const opts: Record<string, any> = { // eslint-disable-line @typescript-eslint/no-explicit-any
    enabled,
    currentSongIdRef: { current: null as string | null },
    playbackSnapshotRef: { current: { currentTime: 0, duration: 0, songId: null as string | null } },
    scrobbleThresholdReachedRef: { current: false },
    hasScrobbledRef: { current: false },
    setIsLoading: vi.fn(),
    queryClient: { invalidateQueries: vi.fn() } as never,
    recordListeningHistory: vi.fn(),
    onRemoteNext: vi.fn(),
    onRemotePrevious: vi.fn(),
    onRemoteLike: vi.fn(),
    ...extra,
  };
  const hook = renderHook((p: typeof opts) => useNativeAudioEngine(p as never), { initialProps: opts });
  return { opts, hook };
}
type QueueArg = {
  repeatMode?: string;
  tracks: Array<{ id: string; liked?: boolean }>; previous: Array<{ id: string; liked?: boolean }>;
  currentSongId: string; remoteSkips: string;
};
const lastQueue = () => native.calls.filter((c) => c.name === 'setQueue').at(-1)?.arg as QueueArg;
const names = () => native.calls.map((c) => c.name);
const tick = (songId: string, positionSec: number, durationSec = 200, isPlaying = true) =>
  act(() => native.emit('positionChange', { songId, positionSec, durationSec, isPlaying, playerState: 'playing' }));

beforeEach(() => {
  // Starred-state lookups stay pending unless a test answers them.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  native.plugin.getState.mockImplementation(() => Promise.resolve({}));
  native.calls.length = 0;
  for (const k of Object.keys(native.listeners)) delete native.listeners[k];
  navidrome.scrobbleSong.mockClear();
  navidrome.scrobbleAtThreshold.mockClear();
  store.reset({ playlist: [song('a'), song('b'), song('c')], currentSongIndex: 0 });
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('trackSource', () => {
  it('says where a queued song came from, your picks first', () => {
    const st = {
      userQueuedSongIds: { n: 'next', e: 'end', now: 'now', both: 'next' },
      aiQueuedSongIds: new Set(['d', 'a', 'both']),
      aiDripSongIds: new Set(['d']),
      autoplayQueuedSongIds: new Set(['p']),
      isRadioSession: false,
    };
    expect(['n', 'e', 'd', 'a', 'p', 'both', 'now', 'x'].map((id) => trackSource(id, st)))
      .toEqual(['next', 'queue', 'drip', 'ai', 'autoplay', 'next', undefined, undefined]);
    expect(trackSource('x', { ...st, isRadioSession: true })).toBe('radio');
    expect(trackSource('a', { ...st, isRadioSession: true })).toBe('ai');
  });
});

describe('previousForNative', () => {
  const list = ['a', 'b', 'c'].map((id) => song(id));
  it('lists the songs before the current one, nearest first, wrapping only on repeat-all', () => {
    const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
    expect(ids(previousForNative(list as never, 1, 4, 'all'))).toEqual(['a', 'c', 'b', 'a']);
    expect(ids(previousForNative(list as never, 2, 4))).toEqual(['b', 'a']);
    // The first song has nothing before it: Back restarts it rather than jumping to the last song.
    expect(previousForNative(list as never, 0, 4, 'off')).toEqual([]);
    expect(previousForNative(list as never, 0, 4, 'one')).toEqual([]);
  });
  it('is empty for a single song or no current song', () => {
    expect(previousForNative([song('a')] as never, 0)).toEqual([]);
    expect(previousForNative(list as never, -1)).toEqual([]);
  });
  it('caps at NATIVE_PREVIOUS_LENGTH', () => {
    expect(previousForNative(list as never, 0, undefined, 'all')).toHaveLength(NATIVE_PREVIOUS_LENGTH);
    const long = Array.from({ length: NATIVE_PREVIOUS_LENGTH + 5 }, (_, i) => song(`s${i}`));
    expect(previousForNative(long as never, NATIVE_PREVIOUS_LENGTH + 4)).toHaveLength(NATIVE_PREVIOUS_LENGTH);
  });
});

describe('useNativeAudioEngine', () => {
  it('does nothing when disabled (web player)', async () => {
    setup(false);
    await flush();
    expect(native.calls).toEqual([]);
    act(() => store.set({ isPlaying: true }));
    expect(native.calls).toEqual([]);
  });

  it('prepares, then plays the current song with an absolute stream URL when play is pressed', async () => {
    setup();
    await flush();
    expect(names()).toEqual(['prepare', 'setQueue']);
    act(() => store.set({ isPlaying: true }));
    const play = native.calls.find((c) => c.name === 'play');
    expect(play?.arg).toMatchObject({ id: 'a', url: `${window.location.origin}/api/navidrome/stream/a`, title: 'Ta' });
  });

  it('pauses and resumes the loaded song instead of reloading it', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    act(() => store.set({ isPlaying: false }));
    act(() => store.set({ isPlaying: true }));
    expect(names().filter((n) => n !== 'prepare' && n !== 'setQueue')).toEqual(['play', 'pause', 'resume']);
  });

  it('cuts to a song picked while playing', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    act(() => store.set({ currentSongIndex: 2 }));
    const plays = native.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id);
    expect(plays).toEqual(['a', 'c']);
  });

  it('resumes from the saved position on the first load (reload / handoff)', async () => {
    store.set({ currentTime: 42 });
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('a', 0);
    expect(native.calls.find((c) => c.name === 'seek')?.arg).toEqual({ positionSec: 42 });
  });

  it('starts a song picked while paused from 0, not at the previous song\'s position', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('a', 23);
    act(() => store.set({ isPlaying: false }));
    act(() => store.set({ currentSongIndex: 2 })); // skip while paused: loads on play
    act(() => store.set({ isPlaying: true }));
    tick('c', 0);
    const plays = native.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id);
    expect(plays).toEqual(['a', 'c']);
    expect(names()).not.toContain('seek');
    expect(store.get().currentTime).toBe(0);
  });

  it('still resumes the saved position when the first song is played after a paused start', async () => {
    store.set({ currentTime: 42 });
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('a', 0);
    act(() => store.set({ isPlaying: false }));
    act(() => store.set({ currentSongIndex: 1 }));
    act(() => store.set({ isPlaying: true }));
    tick('b', 0);
    const seeks = native.calls.filter((c) => c.name === 'seek').map((c) => c.arg);
    expect(seeks).toEqual([{ positionSec: 42 }]); // only the first song resumed
  });

  it('sends repeat-all of a one-song playlist to native as repeat-one', async () => {
    store.reset({ playlist: [song('a')], currentSongIndex: 0, repeatMode: 'all' });
    setup();
    await flush();
    expect(lastQueue()).toMatchObject({ tracks: [], repeatMode: 'one' });
    act(() => store.set({ playlist: [song('a'), song('b')] }));
    expect(lastQueue()).toMatchObject({ repeatMode: 'all' });
  });

  it('mirrors position into the store and scrobbles at the threshold once', async () => {
    const { opts } = setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('a', 50);
    expect(store.get().currentTime).toBe(50);
    expect(navidrome.scrobbleAtThreshold).not.toHaveBeenCalled();
    tick('a', 101);
    tick('a', 102);
    expect(navidrome.scrobbleAtThreshold).toHaveBeenCalledTimes(1);
    expect(opts.scrobbleThresholdReachedRef.current).toBe(true);
  });

  it('pushes the upcoming songs, crossfade length and repeat mode to native', async () => {
    store.set({ crossfadeDuration: 10 });
    setup();
    await flush();
    const q = native.calls.filter((c) => c.name === 'setQueue').at(-1)?.arg as {
      tracks: Array<{ id: string; url: string }>; currentSongId: string; crossfadeSec: number; repeatMode: string;
    };
    expect(q.tracks.map((t) => t.id)).toEqual(['b', 'c']);
    expect(q).toMatchObject({ currentSongId: 'a', crossfadeSec: 10, repeatMode: 'off' });
    expect(q.tracks[0].url).toBe(`${window.location.origin}/api/navidrome/stream/b`);

    act(() => store.set({ repeatMode: 'all', currentSongIndex: 2 }));
    const q2 = native.calls.filter((c) => c.name === 'setQueue').at(-1)?.arg as { tracks: Array<{ id: string }>; currentSongId: string };
    expect(q2.currentSongId).toBe('c');
    // Wraps on repeat-all, and keeps cycling so a locked session doesn't stop after one lap.
    expect(q2.tracks.map((t) => t.id).slice(0, 5)).toEqual(['a', 'b', 'c', 'a', 'b']);
    expect(q2.tracks).toHaveLength(NATIVE_QUEUE_LENGTH);
  });

  it('does not push an unchanged queue twice', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true })); // re-pushed once: native now handles skips
    const pushes = native.calls.filter((c) => c.name === 'setQueue').length;
    act(() => store.set({ currentTime: 5 }));
    act(() => store.set({ isPlaying: false }));
    act(() => store.set({ isPlaying: true }));
    expect(native.calls.filter((c) => c.name === 'setQueue')).toHaveLength(pushes);
  });

  it('catches the store up after a native crossfade without restarting the song', async () => {
    const { opts } = setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('a', 191);
    act(() => native.emit('trackChanged', {
      songId: 'b', previousSongId: 'a', previousPositionSec: 191, previousDurationSec: 200, reason: 'crossfade',
    }));
    expect(store.get().currentSongIndex).toBe(1);
    expect(opts.recordListeningHistory).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'a', 191, 200);
    expect(navidrome.scrobbleSong).toHaveBeenCalledWith('a', true);
    expect(native.calls.filter((c) => c.name === 'play')).toHaveLength(1); // only the first play of a
    expect(opts.currentSongIdRef.current).toBe('b');
    const q = native.calls.filter((c) => c.name === 'setQueue').at(-1)?.arg as { tracks: Array<{ id: string }>; currentSongId: string };
    expect(q.currentSongId).toBe('b');
    expect(q.tracks.map((t) => t.id)).toEqual(['c']);
    tick('b', 3);
    expect(store.get().currentTime).toBe(3);
  });

  it('replays several native transitions that queued up while JS was suspended', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    act(() => {
      native.emit('trackChanged', { songId: 'b', previousSongId: 'a', previousPositionSec: 195, previousDurationSec: 200, reason: 'crossfade' });
      native.emit('trackChanged', { songId: 'c', previousSongId: 'b', previousPositionSec: 196, previousDurationSec: 200, reason: 'ended' });
    });
    expect(store.get().currentSongIndex).toBe(2);
    expect(navidrome.scrobbleSong).toHaveBeenCalledTimes(2);
    expect(native.calls.filter((c) => c.name === 'play')).toHaveLength(1);
  });

  it('follows the store if it lands on another song than native (queue changed meanwhile)', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    // Native went to 'x', which is no longer in the playlist.
    act(() => native.emit('trackChanged', { songId: 'x', previousSongId: 'a', previousPositionSec: 199, previousDurationSec: 200, reason: 'ended' }));
    const plays = native.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id);
    expect(plays).toEqual(['a', 'b']); // store moved to b, so native is told to play b
  });

  it('moves on after a song native skipped as unplayable, without scrobbling or a skip signal', async () => {
    const { opts } = setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('a', 1);
    act(() => native.emit('trackChanged', { songId: 'b', previousSongId: 'a', previousPositionSec: 1, previousDurationSec: 200, reason: 'error' }));
    expect(store.get().currentSongIndex).toBe(1);
    expect(navidrome.scrobbleSong).not.toHaveBeenCalled();
    expect(opts.recordListeningHistory).not.toHaveBeenCalled();
    expect(native.calls.filter((c) => c.name === 'play')).toHaveLength(1); // native already plays b
  });

  it('handles a native repeat-one restart without advancing', async () => {
    store.set({ repeatMode: 'one' });
    const { opts } = setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    act(() => native.emit('trackChanged', { songId: 'a', previousSongId: 'a', previousPositionSec: 200, previousDurationSec: 200, reason: 'repeat' }));
    expect(store.get().currentSongIndex).toBe(0);
    expect(opts.recordListeningHistory).toHaveBeenCalledTimes(1);
    expect(opts.scrobbleThresholdReachedRef.current).toBe(false);
    expect(native.calls.filter((c) => c.name === 'play')).toHaveLength(1);
  });

  it('lets the store decide when the native queue ran out (trackEnded)', async () => {
    store.set({ currentSongIndex: 2 });
    const { opts } = setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    tick('c', 199);
    act(() => native.emit('trackEnded', { songId: 'c' }));
    expect(opts.recordListeningHistory).toHaveBeenCalledTimes(1);
    expect(store.get().isPlaying).toBe(false); // fake store stops at the end
    expect(names().at(-1)).toBe('pause');
  });

  it('hands native a long queue so a locked session does not run dry', async () => {
    const many = Array.from({ length: 60 }, (_, i) => song(`s${i}`));
    store.set({ playlist: many, currentSongIndex: 0 });
    setup();
    await flush();
    const q = native.calls.filter((c) => c.name === 'setQueue').at(-1)?.arg as { tracks: unknown[] };
    expect(q.tracks).toHaveLength(NATIVE_QUEUE_LENGTH);
  });

  it('asks AI DJ to keep enough songs ahead, and again when the app goes to the background', async () => {
    store.set({ aiDJEnabled: true });
    setup();
    await flush();
    const monitor = store.get().monitorQueueForAIDJ as ReturnType<typeof vi.fn>;
    expect(monitor).toHaveBeenCalledWith({ minAhead: NATIVE_AI_DJ_MIN_AHEAD });
    monitor.mockClear();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(monitor).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('does not bother AI DJ when it is off, loading, or enough songs are queued', async () => {
    store.set({ aiDJEnabled: true, aiDJIsLoading: true });
    setup();
    await flush();
    expect(store.get().monitorQueueForAIDJ).not.toHaveBeenCalled();
    const many = Array.from({ length: 20 }, (_, i) => song(`s${i}`));
    act(() => store.set({ aiDJIsLoading: false, playlist: many, currentSongIndex: 0 }));
    expect(store.get().monitorQueueForAIDJ).not.toHaveBeenCalled();
  });

  it('applies lock-screen play/pause to the store without echoing a command back', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    native.calls.length = 0;
    act(() => native.emit('remoteCommand', { command: 'pause' }));
    expect(store.get().isPlaying).toBe(false);
    expect(store.get().markUserPause).toHaveBeenCalled();
    act(() => native.emit('remoteCommand', { command: 'play' }));
    expect(store.get().isPlaying).toBe(true);
    expect(native.calls).toEqual([]); // native already acted; no pause/resume echo
  });

  it('routes lock-screen next/previous through the player handlers', async () => {
    const { opts } = setup();
    await flush();
    act(() => native.emit('remoteCommand', { command: 'next' }));
    act(() => native.emit('remoteCommand', { command: 'previous' }));
    expect(opts.onRemoteNext).toHaveBeenCalledTimes(1);
    expect(opts.onRemotePrevious).toHaveBeenCalledTimes(1);
  });

  describe('lock-screen Next on the last song (#623)', () => {
    it('is ignored with repeat off, so the music keeps playing', async () => {
      const { opts } = setup();
      await flush();
      act(() => store.set({ currentSongIndex: 2, isPlaying: true }));
      act(() => native.emit('remoteCommand', { command: 'next' }));
      expect(opts.onRemoteNext).not.toHaveBeenCalled();
      expect(store.get().isPlaying).toBe(true);
      expect(store.get().currentSongIndex).toBe(2);
    });

    it('asks AI DJ for more songs instead', async () => {
      const { opts } = setup();
      await flush();
      act(() => store.set({ currentSongIndex: 2, isPlaying: true, aiDJEnabled: true }));
      (store.get().monitorQueueForAIDJ as ReturnType<typeof vi.fn>).mockClear();
      act(() => native.emit('remoteCommand', { command: 'next' }));
      expect(opts.onRemoteNext).not.toHaveBeenCalled();
      expect(store.get().monitorQueueForAIDJ).toHaveBeenCalled();
    });

    it('still wraps on repeat-all', async () => {
      const { opts } = setup();
      await flush();
      act(() => store.set({ currentSongIndex: 2, repeatMode: 'all' }));
      act(() => native.emit('remoteCommand', { command: 'next' }));
      expect(opts.onRemoteNext).toHaveBeenCalledTimes(1);
    });
  });

  it('sends cover art for the lock screen when the song has an album (#621)', () => {
    expect(toNativeTrack({ ...song('a'), albumId: 'al 1' } as never, 'https://x.test').artworkUrl)
      .toBe('https://x.test/api/navidrome/rest/getCoverArt?id=al%201&size=600');
    expect(toNativeTrack(song('b') as never, 'https://x.test').artworkUrl).toBeUndefined();
  });

  it('turns songs from a native tab into store songs that stream through the app (N1)', () => {
    const [s] = songsFromNative([{ id: 'a/b', title: 'T', artist: 'A', album: 'L', albumId: 'al', durationSec: 200 }]);
    expect(s).toEqual({
      id: 'a/b', url: '/api/navidrome/stream/a%2Fb', title: 'T', name: 'T', artist: 'A', album: 'L', albumId: 'al', duration: 200, track: 0,
    });
  });

  it('follows a queue a native screen started, without asking native to play it again (N3-lite)', async () => {
    const playSong = vi.fn((id: string, list: never[]) => {
      store.set({ playlist: list, currentSongIndex: (list as { id: string }[]).findIndex((x) => x.id === id), isPlaying: true });
    });
    store.set({ playSong, isShuffled: true, originalQueue: [{ id: 'old' }] } as never);
    setup();
    await flush();
    native.calls.length = 0;
    act(() => native.emit('queueReplaced', {
      index: 1,
      songs: [{ id: 'x', title: 'X', artist: 'A' }, { id: 'y', title: 'Y', artist: 'B', durationSec: 100 }],
    }));
    await flush();
    expect(playSong).toHaveBeenCalledWith('y', expect.any(Array));
    expect(store.get().currentSongIndex).toBe(1);
    expect(store.get().isPlaying).toBe(true);
    expect(native.calls.filter((c) => c.name === 'play' || c.name === 'crossfadeTo')).toEqual([]);
    // Native plays the list in the order it sent: shuffle off, the old order forgotten.
    expect(store.get()).toMatchObject({ isShuffled: false, originalQueue: [] });
  });

  it('stays paused on the next song when the sleep timer stops at the end of a song', async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true }));
    native.calls.length = 0;
    act(() => native.emit('remoteCommand', { command: 'pause' }));
    act(() => native.emit('trackChanged', { songId: 'b', previousSongId: 'a', previousPositionSec: 200, previousDurationSec: 200, reason: 'sleep' }));
    await flush();
    expect(store.get().currentSongIndex).toBe(1);
    expect(store.get().isPlaying).toBe(false);
    expect(native.calls.filter((c) => c.name === 'play' || c.name === 'resume')).toEqual([]);
  });

  it('tells native whether the AI DJ is on', async () => {
    store.set({ aiDJEnabled: true, currentSongIndex: 0 });
    setup();
    await flush();
    expect(lastQueue()).toMatchObject({ aiDJ: true });
  });

  it("sends the AI DJ's top-up point and batch size, the app's defaults when unset", async () => {
    store.set({ aiDJEnabled: true, currentSongIndex: 0 });
    setup();
    await flush();
    expect(lastQueue()).toMatchObject({ aiDJTopUpAt: 2, aiDJBatch: 3 });
  });

  it("doesn't empty native's queue before the store has restored one (#620)", async () => {
    store.reset({ playlist: [], currentSongIndex: -1 });
    setup();
    await flush();
    expect(native.calls.filter((c) => c.name === 'setQueue')).toHaveLength(0);
    act(() => store.set({ playlist: [song('a'), song('b')], currentSongIndex: 0 }));
    expect(lastQueue()).toMatchObject({ currentSongId: 'a' });
    // A queue cleared later still reaches native.
    act(() => store.set({ playlist: [], currentSongIndex: -1 }));
    expect(lastQueue()).toMatchObject({ currentSongId: null, tracks: [], current: null });
  });

  it('sends the current song and where it is, for native to show before anything plays', async () => {
    store.set({ currentTime: 42 });
    setup();
    await flush();
    expect(lastQueue()).toMatchObject({ current: expect.objectContaining({ id: 'a' }), currentAtSec: 42 });
  });

  it('plays a song native only showed (cued) from where the store is', async () => {
    store.set({ currentTime: 42 });
    setup();
    await flush();
    act(() => native.emit('remoteCommand', { command: 'play', cued: true }));
    expect(store.get().isPlaying).toBe(true);
    tick('a', 0);
    expect(native.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id)).toEqual(['a']);
    expect(native.calls.find((c) => c.name === 'seek')?.arg).toEqual({ positionSec: 42 });
  });

  it("starts a song skipped to while paused from 0, not the last song's position", async () => {
    store.set({ currentTime: 113 });
    setup();
    await flush();
    expect(lastQueue()).toMatchObject({ currentSongId: 'a', currentAtSec: 113 });
    act(() => store.set({ currentSongIndex: 1 }));
    expect(lastQueue()).toMatchObject({ currentSongId: 'b', currentAtSec: 0 });
    act(() => native.emit('remoteCommand', { command: 'play', cued: true }));
    tick('b', 0);
    expect(native.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id)).toEqual(['b']);
    expect(names()).not.toContain('seek');
  });

  it("keeps the position that comes with another device's song", async () => {
    store.set({ currentTime: 113 });
    setup();
    await flush();
    act(() => store.set({ currentSongIndex: 1, currentTime: 30 }));
    expect(lastQueue()).toMatchObject({ currentSongId: 'b', currentAtSec: 30 });
  });

  it('tells native at once when the AI DJ or its settings change', async () => {
    store.set({ aiDJEnabled: true });
    setup();
    await flush();
    act(() => store.set({ aiDJEnabled: false }));
    expect(lastQueue()).toMatchObject({ aiDJ: false });
    act(() => prefs.setRec({ aiDJDripInterval: 5 }));
    expect(lastQueue()).toMatchObject({ aiDJDripEvery: 5 });
    act(() => prefs.setRec(undefined));
  });

  it("doesn't count a song native already counted for its drip", async () => {
    setup();
    await flush();
    act(() => store.set({ isPlaying: true, aiDJEnabled: true, songsPlayedSinceLastRec: 2 } as never));
    const change = { songId: 'b', previousSongId: 'a', previousPositionSec: 199, previousDurationSec: 200, reason: 'ended' };
    act(() => native.emit('trackChanged', { ...change, nativeDrips: true }));
    // this mock's nextSong doesn't count, the real one adds 1: 1 + 1 = 2, unchanged
    expect((store.get() as unknown as { songsPlayedSinceLastRec: number }).songsPlayedSinceLastRec).toBe(1);
    act(() => native.emit('trackChanged', { ...change, songId: 'c', previousSongId: 'b' }));
    expect((store.get() as unknown as { songsPlayedSinceLastRec: number }).songsPlayedSinceLastRec).toBe(1);
  });

  it('a song picked on a native screen wins over another device that plays', async () => {
    setup();
    await flush();
    const playSong = vi.fn((_id: string, list: never[]) => {
      if ((store.get() as unknown as { remoteDevice?: unknown }).remoteDevice) return; // the real store refuses
      store.set({ playlist: list, currentSongIndex: 0, isPlaying: true } as never);
    });
    act(() => store.set({ playSong, remoteDevice: { deviceId: 'd2', deviceName: 'Mac', isPlaying: true } } as never));
    act(() => native.emit('queueReplaced', { index: 0, songs: [{ id: 'y', title: 'Y', artist: '' }] }));
    expect(store.get().playlist.map((x) => x.id)).toEqual(['y']);
    expect(lastQueue()).toMatchObject({ currentSongId: 'y', remoteDevice: null });
    expect(names()).not.toContain('play'); // native already plays it
  });

  it("leaves a song native started itself where it is (JS was asleep)", async () => {
    store.set({ currentTime: 42 });
    setup();
    await flush();
    const play = native.plugin.play;
    native.plugin.play = (() => Promise.resolve({ alreadyPlaying: true })) as never;
    try {
      act(() => native.emit('remoteCommand', { command: 'play', cued: true }));
      await flush();
      tick('a', 60);
      expect(names()).not.toContain('seek');
    } finally { native.plugin.play = play; }
  });

  it('tells native which device plays elsewhere, and clears it when that device stops', async () => {
    setup();
    await flush();
    act(() => store.set({ remoteDevice: { deviceId: 'd2', deviceName: 'Kitchen Mac', isPlaying: true, songName: 'So What', artist: 'Miles Davis' } } as never));
    expect(lastQueue()).toMatchObject({ remoteDevice: 'Kitchen Mac', remoteSong: 'So What · Miles Davis' });
    act(() => store.set({ remoteDevice: { deviceId: 'd2', deviceName: 'Kitchen Mac', isPlaying: false } } as never));
    expect(lastQueue()).toMatchObject({ remoteDevice: null, remoteSong: null });
  });

  it("Play here on a native screen plays the other device's song where it was", async () => {
    setup();
    await flush();
    // The other device was playing c: the store already follows it (queue and position).
    act(() => store.set({ currentSongIndex: 2, currentTime: 61, remoteDevice: { deviceId: 'd2', deviceName: 'Mac', isPlaying: true } } as never));
    act(() => native.emit('remoteCommand', { command: 'takeover' }));
    expect(store.get().isPlaying).toBe(true);
    tick('c', 0);
    const plays = native.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id);
    expect(plays).toEqual(['c']);
    expect(native.calls.filter((c) => c.name === 'seek').map((c) => c.arg)).toEqual([{ positionSec: 61 }]);
  });

  describe('queue edits from native screens', () => {
    const songs = (...ids: string[]) => ids.map((id) => ({ id, url: '', title: id, artist: '', duration: 0 }));
    const withQueue = () => {
      const st = {
        addToQueueNext: vi.fn(), addToQueueEnd: vi.fn(), removeFromQueue: vi.fn(),
        reorderQueue: vi.fn(), clearQueue: vi.fn(),
      };
      store.set({ playlist: songs('a', 'b', 'c', 'd'), currentSongIndex: 1, ...st } as never);
      return st;
    };

    it('plays next and adds to the end through the store', () => {
      const st = withQueue();
      applyQueueCommand({ op: 'next', songs: [{ id: 'x', title: 'X', artist: '' }] });
      expect(st.addToQueueNext).toHaveBeenCalledWith([expect.objectContaining({ id: 'x', url: '/api/navidrome/stream/x' })]);
      applyQueueCommand({ op: 'end', songs: [{ id: 'y', title: 'Y', artist: '' }] });
      expect(st.addToQueueEnd).toHaveBeenCalledWith([expect.objectContaining({ id: 'y' })]);
    });

    it("puts native's drip pick where native put it, as a drip, and restarts the count", () => {
      withQueue();
      store.set({ songsPlayedSinceLastRec: 3, aiQueuedSongIds: new Set(), aiDripSongIds: new Set() } as never);
      applyQueueCommand({ op: 'drip', after: 'c', songs: [{ id: 'z', title: 'Z', artist: '' }] });
      const st = store.get() as unknown as { playlist: { id: string }[]; aiDripSongIds: Set<string>; songsPlayedSinceLastRec: number };
      expect(st.playlist.map((x) => x.id)).toEqual(['a', 'b', 'c', 'z', 'd']);
      expect(st.aiDripSongIds.has('z')).toBe(true);
      expect(st.songsPlayedSinceLastRec).toBe(0);
    });

    it('puts a drip pick after your Play next songs when its spot is gone', () => {
      withQueue();
      store.set({ userQueuedSongIds: { c: 'next' }, aiQueuedSongIds: new Set(), aiDripSongIds: new Set() } as never);
      applyQueueCommand({ op: 'drip', after: 'gone', songs: [{ id: 'z', title: 'Z', artist: '' }] });
      expect(store.get().playlist.map((x) => x.id)).toEqual(['a', 'b', 'c', 'z', 'd']);
    });

    it('maps Up next positions to the playlist, falling back to the song id', () => {
      const st = withQueue();
      applyQueueCommand({ op: 'remove', songId: 'c', position: 0 });
      expect(st.removeFromQueue).toHaveBeenCalledWith(2);
      applyQueueCommand({ op: 'remove', songId: 'd', position: 0 }); // stale position: found by id
      expect(st.removeFromQueue).toHaveBeenLastCalledWith(3);
      applyQueueCommand({ op: 'remove', songId: 'a', position: 5 }); // only songs after the current one
      expect(st.removeFromQueue).toHaveBeenCalledTimes(2);
      applyQueueCommand({ op: 'move', songId: 'd', from: 1, to: 0 });
      expect(st.reorderQueue).toHaveBeenCalledWith(3, 2);
      applyQueueCommand({ op: 'clear' });
      expect(st.clearQueue).toHaveBeenCalled();
    });

    it('keeps songs from native\'s AI DJ as AI DJ picks, once', () => {
      const st = withQueue();
      store.set({ aiQueuedSongIds: new Set<string>(['old']) } as never);
      applyQueueCommand({ op: 'ai', songs: [{ id: 'd', title: 'D', artist: '' }, { id: 'z', title: 'Z', artist: '' }] });
      expect(store.get().playlist.map((x: { id: string }) => x.id)).toEqual(['a', 'b', 'c', 'd', 'z']);
      expect([...((store.get() as unknown as { aiQueuedSongIds: Set<string> }).aiQueuedSongIds)]).toEqual(['old', 'z']);
      expect(st.addToQueueEnd).not.toHaveBeenCalled();
    });

    it('follows shuffle and repeat from native Now Playing', () => {
      withQueue();
      const toggleShuffle = vi.fn();
      store.set({ isShuffled: false, toggleShuffle } as never);
      applyQueueCommand({ op: 'shuffle', on: true });
      expect(toggleShuffle).toHaveBeenCalledTimes(1);
      store.set({ isShuffled: true } as never);
      applyQueueCommand({ op: 'shuffle', on: true }); // already on
      expect(toggleShuffle).toHaveBeenCalledTimes(1);
      applyQueueCommand({ op: 'shuffle', on: false });
      expect(toggleShuffle).toHaveBeenCalledTimes(2);

      // Played already shuffled: keep the order, remember the original one.
      store.set({ isShuffled: false } as never);
      applyQueueCommand({ op: 'shuffle', on: true, original: ['d', 'c', 'nope', 'a'] });
      const s = store.get() as unknown as { isShuffled: boolean; originalQueue: { id: string }[] };
      expect(s.isShuffled).toBe(true);
      expect(s.originalQueue.map((x) => x.id)).toEqual(['d', 'c', 'a']);
      expect(toggleShuffle).toHaveBeenCalledTimes(2);

      applyQueueCommand({ op: 'repeat', mode: 'one' });
      expect(store.get().repeatMode).toBe('one');
      applyQueueCommand({ op: 'repeat', mode: 'bogus' as never });
      expect(store.get().repeatMode).toBe('one');
    });

    it('flips the AI DJ switch from native, saving it like the app does', () => {
      withQueue();
      const setAIDJEnabled = vi.fn((on: boolean) => store.set({ aiDJEnabled: on }));
      store.set({ aiDJEnabled: false, setAIDJEnabled } as never);
      applyQueueCommand({ op: 'aidj', on: true });
      expect(setAIDJEnabled).toHaveBeenCalledWith(true);
      applyQueueCommand({ op: 'aidj', on: true }); // already on
      applyQueueCommand({ op: 'aidj' });
      expect(setAIDJEnabled).toHaveBeenCalledTimes(1);
    });

    it('jumps to a queued song through the store', () => {
      withQueue();
      applyQueueCommand({ op: 'jump', songId: 'd', position: 1 });
      expect(store.get().currentSongIndex).toBe(3);
      expect(store.get().isPlaying).toBe(true);
    });
  });

  describe('lock-screen Next / Back (#577)', () => {
    it('sends native the songs before the current one and lets it handle skips once it plays', async () => {
      store.set({ currentSongIndex: 2 });
      setup();
      await flush();
      const q = lastQueue();
      expect(q.previous.map((t) => t.id)).toEqual(previousForNative(store.get().playlist as never, 2).map((x: { id: string }) => x.id));
      expect(q.previous.map((t) => t.id)).toEqual(['b', 'a']); // repeat off: no wrap to the end
      expect(q.remoteSkips).toBe('js'); // nothing loaded in native yet
      act(() => store.set({ isPlaying: true }));
      expect(lastQueue().remoteSkips).toBe('native');
    });

    it('hands skips back to JS while a speaker or another device plays', async () => {
      const { opts, hook } = setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      hook.rerender({ ...opts, remoteSkipsNative: false });
      expect(lastQueue().remoteSkips).toBe('js');
      hook.rerender({ ...opts, remoteSkipsNative: true });
      expect(lastQueue().remoteSkips).toBe('native');
    });

    it('hands skips to JS after a song is picked while paused, until it plays (native still holds the old song)', async () => {
      store.set({ playlist: [song('a'), song('b'), song('c'), song('d')] });
      setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      act(() => store.set({ isPlaying: false }));
      expect(lastQueue().remoteSkips).toBe('native');
      act(() => store.set({ currentSongIndex: 3 })); // tap d while paused
      expect(lastQueue()).toMatchObject({ currentSongId: 'd', remoteSkips: 'js' });
      act(() => store.set({ isPlaying: true }));
      expect(native.calls.filter((c) => c.name === 'play').at(-1)?.arg).toMatchObject({ id: 'd' });
      expect(lastQueue()).toMatchObject({ currentSongId: 'd', remoteSkips: 'native' });
    });

    it('records a native skip like the Next button (skip signal, no scrobble before the threshold)', async () => {
      const { opts } = setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      tick('a', 20);
      act(() => native.emit('trackChanged', { songId: 'b', previousSongId: 'a', previousPositionSec: 20, previousDurationSec: 200, reason: 'skip' }));
      expect(store.get().currentSongIndex).toBe(1);
      expect(store.get().nextSong).toHaveBeenCalledWith(true);
      expect(opts.recordListeningHistory).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'a', 20, 200, true);
      expect(navidrome.scrobbleSong).not.toHaveBeenCalled();
      expect(native.calls.filter((c) => c.name === 'play')).toHaveLength(1); // native already plays b
    });

    it('scrobbles a skipped song that got past the threshold while JS was suspended', async () => {
      setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      act(() => native.emit('trackChanged', { songId: 'b', previousSongId: 'a', previousPositionSec: 150, previousDurationSec: 200, reason: 'skip' }));
      expect(navidrome.scrobbleSong).toHaveBeenCalledWith('a', true);
    });

    it('does not resume native after a skip made while paused', async () => {
      setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      act(() => store.set({ isPlaying: false }));
      native.calls.length = 0;
      act(() => native.emit('trackChanged', { songId: 'b', previousSongId: 'a', previousPositionSec: 10, previousDurationSec: 200, reason: 'skip' }));
      expect(store.get().currentSongIndex).toBe(1);
      expect(names()).not.toContain('resume');
      expect(names()).not.toContain('play');
    });

    it('stays paused when a paused skip wraps a repeat-all playlist (nextSong would start playback)', async () => {
      store.set({ currentSongIndex: 2, repeatMode: 'all' });
      setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      act(() => store.set({ isPlaying: false }));
      native.calls.length = 0;
      act(() => native.emit('trackChanged', { songId: 'a', previousSongId: 'c', previousPositionSec: 10, previousDurationSec: 200, reason: 'skip' }));
      expect(store.get().currentSongIndex).toBe(0);
      expect(store.get().isPlaying).toBe(false);
      expect(names()).not.toContain('resume');
      expect(names()).not.toContain('play');
    });

    it('goes back a song after a native Back, recording nothing', async () => {
      store.set({ currentSongIndex: 1 });
      const { opts } = setup();
      await flush();
      act(() => store.set({ isPlaying: true }));
      act(() => native.emit('trackChanged', { songId: 'a', previousSongId: 'b', previousPositionSec: 2, previousDurationSec: 200, reason: 'previous' }));
      expect(store.get().previousSong).toHaveBeenCalled();
      expect(store.get().currentSongIndex).toBe(0);
      expect(opts.recordListeningHistory).not.toHaveBeenCalled();
      expect(navidrome.scrobbleSong).not.toHaveBeenCalled();
      expect(native.calls.filter((c) => c.name === 'play')).toHaveLength(1);
    });
  });

  describe('lock-screen Like (#617)', () => {
    const like = (seq: number, songId: string, liked = true) => ({ seq, songId, liked, title: `T${songId}`, artist: 'A' });
    const acked = () => native.calls.filter((c) => c.name === 'ackRemoteLikes').flatMap((c) => (c.arg as { seqs: number[] }).seqs);
    const deferred = () => {
      let resolve!: () => void;
      let reject!: (e: Error) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    it('stars the song the Like was tapped for, once, and acks it after it is saved', async () => {
      const save = deferred();
      const { opts } = setup(true, { onRemoteLike: vi.fn(() => save.promise) });
      await flush();
      act(() => store.set({ isPlaying: true, currentSongIndex: 2 }));
      act(() => native.emit('remoteLike', like(1, 'b')));
      act(() => native.emit('remoteLike', like(1, 'b'))); // delivered twice
      await flush();
      expect(opts.onRemoteLike).toHaveBeenCalledTimes(1);
      expect(opts.onRemoteLike).toHaveBeenCalledWith({ id: 'b', title: 'Tb', artist: 'A' }, true);
      expect(acked()).toEqual([]); // not saved yet
      save.resolve();
      await flush();
      expect(acked()).toEqual([1]);
    });

    it('keeps a like that could not be saved, restores the starred state and retries when back online', async () => {
      const onRemoteLike = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
      setup(true, { onRemoteLike });
      await flush();
      act(() => native.emit('remoteLike', like(1, 'b')));
      expect(lastQueue().tracks.find((t) => t.id === 'b')?.liked).toBe(true);
      await flush();
      await flush();
      expect(acked()).toEqual([]);
      expect(lastQueue().tracks.find((t) => t.id === 'b')?.liked).toBeUndefined();
      // Native still holds the tap; coming back online applies it again.
      native.plugin.getState.mockImplementation(() => Promise.resolve({ pendingLikes: [like(1, 'b')] }));
      act(() => { window.dispatchEvent(new Event('online')); });
      await flush();
      await flush();
      await flush();
      expect(onRemoteLike).toHaveBeenCalledTimes(2);
      expect(acked()).toEqual([1]);
    });

    it('uses the title native sent for a song no longer in the queue', async () => {
      const { opts } = setup();
      await flush();
      act(() => native.emit('remoteLike', { seq: 1, songId: 'gone', liked: false, title: 'Old', artist: 'Someone' }));
      await flush();
      expect(opts.onRemoteLike).toHaveBeenCalledWith({ id: 'gone', title: 'Old', artist: 'Someone' }, false);
    });

    it('applies likes native still holds when the page starts (web view reloaded)', async () => {
      native.plugin.getState.mockImplementation(() => Promise.resolve({ pendingLikes: [like(4, 'c'), like(3, 'a', false)] }));
      const { opts } = setup();
      await flush();
      await flush();
      await flush();
      expect(opts.onRemoteLike.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id)).toEqual(['a', 'c']);
      expect(acked().sort()).toEqual([3, 4]);
    });

    it('still applies older pending likes when a newer live one arrives first', async () => {
      let answer!: (v: unknown) => void;
      native.plugin.getState.mockImplementation(() => new Promise((res) => { answer = res as (v: unknown) => void; }));
      const { opts } = setup();
      await flush();
      act(() => native.emit('remoteLike', like(5, 'c')));
      await flush();
      expect(acked()).toEqual([5]);
      answer({ pendingLikes: [like(3, 'a'), like(4, 'b'), like(5, 'c')] });
      await flush();
      await flush();
      expect(opts.onRemoteLike.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id)).toEqual(['c', 'a', 'b']);
      expect(acked().sort()).toEqual([3, 4, 5]);
    });

    it('sends only the final state for a like then unlike of one song', async () => {
      const { opts } = setup();
      await flush();
      act(() => {
        native.emit('remoteLike', like(1, 'b', true));
        native.emit('remoteLike', like(2, 'b', false));
      });
      await flush();
      await flush();
      expect(opts.onRemoteLike).toHaveBeenCalledTimes(1);
      expect(opts.onRemoteLike).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), false);
      expect(acked().sort()).toEqual([1, 2]);
    });

    it('saves taps for one song one after another', async () => {
      const first = deferred();
      const onRemoteLike = vi.fn().mockImplementationOnce(() => first.promise).mockResolvedValue(undefined);
      setup(true, { onRemoteLike });
      await flush();
      act(() => native.emit('remoteLike', like(1, 'b', true)));
      await flush();
      act(() => native.emit('remoteLike', like(2, 'b', false)));
      await flush();
      expect(onRemoteLike).toHaveBeenCalledTimes(1); // the unlike waits for the like
      first.resolve();
      await flush();
      await flush();
      expect(onRemoteLike).toHaveBeenCalledTimes(2);
      expect(onRemoteLike.mock.calls[1][1]).toBe(false);
    });

    it('tells native the playing song is starred', async () => {
      const { opts, hook } = setup();
      await flush();
      hook.rerender({ ...opts, currentLike: { songId: 'a', liked: true } });
      expect(native.calls.filter((c) => c.name === 'setNowPlayingLiked').at(-1)?.arg).toEqual({ songId: 'a', liked: true });
      hook.rerender({ ...opts, currentLike: { songId: 'a', liked: false } });
      expect(native.calls.filter((c) => c.name === 'setNowPlayingLiked').at(-1)?.arg).toEqual({ songId: 'a', liked: false });
    });

    it('looks up which queued songs are starred and sends it with the queue', async () => {
      const fetchMock = vi.fn((_url: string) => Promise.resolve({ ok: true, json: () => Promise.resolve({ liked: ['c'] }) }));
      vi.stubGlobal('fetch', fetchMock);
      store.set({ currentSongIndex: 0 });
      setup();
      await flush();
      await flush();
      await flush();
      expect(decodeURIComponent(fetchMock.mock.calls[0][0])).toContain('songIds=b,c');
      const q = lastQueue();
      expect(q.tracks.map((t) => [t.id, t.liked])).toEqual([['b', false], ['c', true]]);
    });

    it('drops a starred-state answer that a newer like change made stale', async () => {
      const answers: Array<(liked: string[]) => void> = [];
      vi.stubGlobal('fetch', vi.fn(() => new Promise((res) => {
        answers.push((liked) => res({ ok: true, json: () => Promise.resolve({ liked }) }));
      })));
      setup();
      await flush();
      expect(answers).toHaveLength(1);
      act(() => { window.dispatchEvent(new Event('playback-feedback-update')); });
      expect(answers).toHaveLength(2); // looked up again right away
      answers[0](['c']); // the old answer: c starred
      await flush();
      await flush();
      expect(lastQueue().tracks.find((t) => t.id === 'c')?.liked).toBeUndefined();
      answers[1]([]); // the new answer: c no longer starred
      await flush();
      await flush();
      expect(lastQueue().tracks.find((t) => t.id === 'c')?.liked).toBe(false);
    });

    it('marks a lock-screen like on the queued song right away', async () => {
      setup();
      await flush();
      act(() => native.emit('remoteLike', like(1, 'b')));
      expect(lastQueue().tracks.find((t) => t.id === 'b')?.liked).toBe(true);
    });
  });

  it('loads a song picked while paused only when play is pressed', async () => {
    setup();
    await flush();
    act(() => store.set({ currentSongIndex: 1 }));
    expect(names()).not.toContain('play');
    act(() => store.set({ isPlaying: true }));
    expect(native.calls.find((c) => c.name === 'play')?.arg).toMatchObject({ id: 'b' });
  });

  it('unsubscribes on unmount', async () => {
    const { hook } = setup();
    await flush();
    hook.unmount();
    await flush();
    native.calls.length = 0;
    act(() => store.set({ isPlaying: true }));
    expect(native.calls).toEqual([]);
  });
});

describe('upcomingForNative', () => {
  const pl = ['a', 'b', 'c', 'd'].map((id) => song(id));
  const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);

  it('lists the songs after the current one', () => {
    expect(ids(upcomingForNative(pl, 1, 'off'))).toEqual(['c', 'd']);
  });
  it('stops at the end without repeat-all', () => {
    expect(ids(upcomingForNative(pl, 3, 'off'))).toEqual([]);
  });
  it('wraps around on repeat-all', () => {
    expect(ids(upcomingForNative(pl, 2, 'all', 3))).toEqual(['d', 'a', 'b']);
  });
  it('keeps cycling a short repeat-all playlist so a locked session does not stop after one lap', () => {
    expect(ids(upcomingForNative(pl, 2, 'all', 9))).toEqual(['d', 'a', 'b', 'c', 'd', 'a', 'b', 'c', 'd']);
    expect(upcomingForNative(pl, 0, 'all')).toHaveLength(NATIVE_QUEUE_LENGTH);
  });
  it('caps the length', () => {
    expect(ids(upcomingForNative(pl, 0, 'all', 2))).toEqual(['b', 'c']);
    expect(ids(upcomingForNative(pl, 0, 'off', 2))).toEqual(['b', 'c']);
  });
  it('never repeats on repeat-one or off (native handles repeat-one itself)', () => {
    expect(ids(upcomingForNative(pl, 1, 'one'))).toEqual(['c', 'd']);
  });
  it('is empty with nothing playing or a single song', () => {
    expect(upcomingForNative(pl, -1, 'all')).toEqual([]);
    expect(upcomingForNative([song('a')], 0, 'all')).toEqual([]);
  });
});

describe('watchWebAudio', () => {
  it('reports web audio starting in native mode, and restores AudioContext on cleanup', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    class FakeCtx { state = 'suspended'; }
    const original = window.AudioContext;
    window.AudioContext = FakeCtx as unknown as typeof AudioContext;
    const stop = watchWebAudio();
    const ctx = new window.AudioContext();
    expect(ctx).toBeInstanceOf(FakeCtx);
    const audio = document.createElement('audio');
    document.body.appendChild(audio);
    audio.dispatchEvent(new Event('play'));
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages).toContain('[NATIVE] AudioContext created in native mode');
    expect(messages).toContain('[NATIVE] web media element played in native mode');
    stop();
    expect(window.AudioContext).toBe(FakeCtx);
    window.AudioContext = original;
    audio.remove();
    warn.mockRestore();
  });
});
