// @vitest-environment jsdom
/** The desktop: who asks the AI DJ for a short list. It used to be asked only after a Next, and not after the first. */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { useAIDJRefill } from '../useAIDJRefill';

const songs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `s${i}`, artist: 'A', albumId: '', duration: 200, track: 0, url: '' }) as unknown as Song);
const set = (x: Partial<ReturnType<typeof useAudioStore.getState>>) => act(() => useAudioStore.setState(x));
let ask: ReturnType<typeof vi.fn>;

beforeEach(() => {
  ask = vi.fn(async () => {});
  const p = usePreferencesStore.getState().preferences;
  usePreferencesStore.setState({ preferences: { ...p, recommendationSettings: { ...p.recommendationSettings, aiDJQueueThreshold: 2 } } });
  useAudioStore.setState({ playlist: [], currentSongIndex: -1, isPlaying: false, aiDJEnabled: true, aiDJIsLoading: false, repeatMode: 'off', monitorQueueForAIDJ: ask as never });
});

it('a list of one song: as it starts', () => {
  renderHook(() => useAIDJRefill());
  expect(ask).not.toHaveBeenCalled();
  set({ playlist: songs(1), currentSongIndex: 0, isPlaying: true });
  expect(ask).toHaveBeenCalledTimes(1);
  set({ currentTime: 12 }); // not at every tick
  expect(ask).toHaveBeenCalledTimes(1);
});

it('a page that opens on the last song and plays', () => {
  useAudioStore.setState({ playlist: songs(3), currentSongIndex: 2, isPlaying: true });
  renderHook(() => useAIDJRefill());
  expect(ask).toHaveBeenCalledTimes(1);
});

it('a longer list: when two are left', () => {
  renderHook(() => useAIDJRefill());
  set({ playlist: songs(6), currentSongIndex: 0, isPlaying: true });
  set({ currentSongIndex: 2 });
  expect(ask).not.toHaveBeenCalled();
  set({ currentSongIndex: 3 });
  expect(ask).toHaveBeenCalledTimes(1);
});

it.each([
  ['paused', { isPlaying: false }],
  ['the AI DJ is off', { aiDJEnabled: false }],
  ['the list repeats', { repeatMode: 'all' as const }],
  ['it is looking already', { aiDJIsLoading: true }],
])('not when %s', (_why, x) => {
  renderHook(() => useAIDJRefill());
  set({ playlist: songs(1), currentSongIndex: 0, isPlaying: true, ...x });
  expect(ask).not.toHaveBeenCalled();
});

it('not in the iPhone app, which has its own', () => {
  renderHook(() => useAIDJRefill({ enabled: false }));
  set({ playlist: songs(1), currentSongIndex: 0, isPlaying: true });
  expect(ask).not.toHaveBeenCalled();
});
