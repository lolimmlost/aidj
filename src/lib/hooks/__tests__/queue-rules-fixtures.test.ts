// @vitest-environment jsdom
/**
 * The rules of the play queue as data (#629), in mobile/ios/fixtures/queue-rules.json. The iOS
 * app's own queue runs the same cases (PlayQueueTests.swift in mobile/ios/AIDJKit). Here: the real
 * store and the real hook that drives the iOS player, with a phone that skips as the plugin does.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const phone = vi.hoisted(() => ({
  listeners: {} as Record<string, Array<(data: unknown) => void>>,
  queue: null as { tracks: { id: string }[]; previous: { id: string }[]; repeatMode: string; remoteSkips: string } | null,
}));
vi.mock('@/lib/mobile/native-audio', () => ({
  isNativeAudioAvailable: () => true,
  NativeAudio: new Proxy({}, {
    get: (_t, name: string) => {
      if (name === 'then') return undefined;
      if (name === 'addListener') {
        return (event: string, cb: (data: unknown) => void) => {
          (phone.listeners[event] ??= []).push(cb);
          return Promise.resolve({ remove: async () => {} });
        };
      }
      return (arg?: unknown) => {
        if (name === 'setQueue') phone.queue = arg as typeof phone.queue;
        return Promise.resolve({});
      };
    },
  }),
}));
vi.mock('@/lib/services/navidrome', () => ({ scrobbleSong: vi.fn(async () => true), scrobbleAtThreshold: vi.fn(async () => {}) }));
vi.mock('../usePlaybackSync', () => ({ announcePlayback: (apply: () => void) => apply() }));

import { useAudioStore } from '@/lib/stores/audio';
import type { Song } from '@/lib/types/song';
import { previousForNative, upcomingForNative, useNativeAudioEngine } from '../useNativeAudioEngine';

interface Moved { plays: string; upcoming: string[]; shuffleOff?: string[] }
interface Case {
  name: string;
  ids: string[];
  index: number;
  repeat: 'off' | 'all' | 'one';
  shuffle: boolean;
  original?: string[];
  limits?: { upcoming: number; previous: number };
  expect: { upcoming: string[]; previous: string[]; repeat: string; next: Moved | null; back: Moved | 'restart' | null };
  web?: string;
}
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const { cases } = JSON.parse(read('../../../../mobile/ios/fixtures/queue-rules.json')) as { cases: Case[] };

const song = (id: string) => ({ id, url: `/s/${id}`, name: id, title: id, artist: id, albumId: '', duration: 200, track: 0 }) as Song;
const st = () => useAudioStore.getState();
const emit = (event: string, data: unknown) => act(() => (phone.listeners[event] ?? []).forEach((cb) => cb(data)));
const settled = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

/** The queue of a case, playing on the phone. */
async function play(c: Case) {
  useAudioStore.setState({
    playlist: c.ids.map(song), currentSongIndex: c.index, isPlaying: c.ids.length > 0, repeatMode: c.repeat,
    isShuffled: c.shuffle, originalQueue: (c.original ?? []).map(song),
  });
  const ref = (current: unknown) => ({ current });
  return renderHook(() => useNativeAudioEngine({
    enabled: true, currentSongIdRef: ref(null), playbackSnapshotRef: ref({ currentTime: 0, duration: 0, songId: null }),
    scrobbleThresholdReachedRef: ref(false), hasScrobbledRef: ref(false), setIsLoading: () => {},
    queryClient: { invalidateQueries: vi.fn() }, recordListeningHistory: vi.fn(),
    // What PlayerBar does with them.
    onRemoteNext: () => st().nextSong(true), onRemotePrevious: () => st().previousSong(),
  } as never));
}

const ids = (songs: { id: string }[]) => songs.map((x) => x.id);
/** The web sends the phone several laps of a list on repeat all: the first one. */
const lap = (songs: { id: string }[], c: Case) => ids(songs).slice(0, Math.max(0, c.ids.length - 1));
const upcoming = (c: Case) => lap(upcomingForNative(st().playlist as never, st().currentSongIndex, st().repeatMode, c.limits?.upcoming), c);
const previous = (c: Case) => lap(previousForNative(st().playlist as never, st().currentSongIndex, c.limits?.previous, st().repeatMode), c);

/** As the plugin's skipNext and skipBack: it goes to the first song it has, and tells the page; with none, Next is the page's. */
function press(button: 'next' | 'previous') {
  const to = (button === 'next' ? phone.queue?.tracks : phone.queue?.previous)?.[0]?.id;
  const from = st().playlist[st().currentSongIndex]?.id;
  if (to) emit('trackChanged', { songId: to, previousSongId: from, previousPositionSec: 1, previousDurationSec: 200, reason: button === 'next' ? 'skip' : 'previous' });
  else if (button === 'next') emit('remoteCommand', { command: 'next' });
  return !!to;
}
/** What came of it: where the queue is now, or that the music stopped. */
const outcome = (c: Case, indexBefore: number): Moved | string | null => {
  if (!st().isPlaying) return `stopped at ${st().playlist[st().currentSongIndex]?.id}`;
  return st().currentSongIndex === indexBefore ? null : { plays: st().playlist[st().currentSongIndex].id, upcoming: upcoming(c) };
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  phone.queue = null;
  for (const k of Object.keys(phone.listeners)) delete phone.listeners[k];
  useAudioStore.setState(useAudioStore.getInitialState(), true);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('queue-rules.json', () => {
  it('has complete cases, each with its own name', () => {
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
    for (const c of cases) {
      expect(Object.keys(c.expect).sort(), c.name).toEqual(['back', 'next', 'previous', 'repeat', 'upcoming']);
      expect(!!c.original, c.name).toBe(c.shuffle);
    }
  });

  for (const c of cases.filter((x) => !x.web)) {
    it(c.name, async () => {
      const page = await play(c);
      await settled();
      expect(upcoming(c)).toEqual(c.expect.upcoming);
      expect(previous(c)).toEqual(c.expect.previous);
      if (!c.ids.length) { // an empty queue isn't sent (#620)
        expect(phone.queue).toBeNull();
        st().nextSong(true);
        st().previousSong();
        expect(st().playlist).toEqual([]);
        return page.unmount();
      }
      expect(phone.queue?.repeatMode).toBe(c.expect.repeat);
      expect(phone.queue?.remoteSkips).toBe('native');

      press('next');
      const { shuffleOff, ...next } = c.expect.next ?? {};
      expect(outcome(c, c.index)).toEqual(c.expect.next && next);
      if (shuffleOff) {
        act(() => st().toggleShuffle());
        expect(upcoming(c)).toEqual(shuffleOff);
      }
      page.unmount();

      const again = await play(c);
      await settled();
      const moved = press('previous');
      expect(moved ? outcome(c, c.index) : 'restart').toEqual(c.expect.back);
      again.unmount();
    });
  }
});
