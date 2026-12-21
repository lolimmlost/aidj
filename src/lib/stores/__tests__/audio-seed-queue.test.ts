/**
 * Seeding the queue when the AI DJ is switched on (seedQueueWithRecommendations):
 * a few seed points, fetched at once, inserted into the queue as it is when they arrive,
 * and never holding up the AI DJ's own top-up.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useAudioStore } from '../audio';
import { usePreferencesStore } from '../preferences';
import type { Song } from '@/lib/types/song';

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const song = (id: string) => ({ id, name: id, title: id, artist: `artist-${id}`, album: '', albumId: '', duration: 200, track: 0, url: '' }) as unknown as Song;

describe('audio store — seeding the queue', () => {
  beforeEach(() => {
    const prefs = usePreferencesStore.getState().preferences;
    usePreferencesStore.setState({
      preferences: { ...prefs, recommendationSettings: { ...prefs.recommendationSettings, aiDJSeedQueueEnabled: true, aiDJSeedDensity: 2 } },
    });
    useAudioStore.setState({
      playlist: Array.from({ length: 400 }, (_, i) => song(`s${i}`)),
      currentSongIndex: 0,
      aiDJEnabled: true,
      aiDJIsLoading: false,
      aiDJSeeding: false,
      aiQueuedSongIds: new Set(),
      aiDJRecentlyRecommended: [],
      aiDJLastQueueTime: 0,
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('asks for at most 5 picks over a long list, all at once, and leaves the top-up free', async () => {
    const pending: Array<() => void> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const seed = JSON.parse(String((init as RequestInit).body)).currentSong.id as string;
      return new Promise((resolve) => pending.push(() => resolve(new Response(JSON.stringify({ recommendations: [song(`ai-${seed}`)] })))));
    });

    const done = useAudioStore.getState().seedQueueWithRecommendations();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(5); // in parallel: none has answered yet
    expect(useAudioStore.getState().aiDJIsLoading).toBe(false); // the top-up isn't blocked
    expect(useAudioStore.getState().aiDJSeeding).toBe(true);

    pending.forEach((r) => r());
    await done;
    const ids = useAudioStore.getState().playlist.map((s) => s.id);
    expect(ids.filter((id) => id.startsWith('ai-'))).toHaveLength(5);
    expect(ids[ids.indexOf('s1') + 1]).toBe('ai-s1'); // right after its seed song
    expect(useAudioStore.getState().aiDJSeeding).toBe(false);
    expect(useAudioStore.getState().aiDJLastQueueTime).toBe(0); // no cooldown for the top-up
  });

  it('adds nothing when the AI DJ is switched off while it waited', async () => {
    let answer: (() => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ recommendations: [song('ai-x')] })));
    }));
    useAudioStore.setState({ playlist: [song('a'), song('b'), song('c'), song('d')], currentSongIndex: 0 });
    const done = useAudioStore.getState().seedQueueWithRecommendations();
    await Promise.resolve();
    useAudioStore.setState({ aiDJEnabled: false });
    answer?.();
    await done;
    expect(useAudioStore.getState().playlist).toHaveLength(4);
    expect(useAudioStore.getState().aiDJSeeding).toBe(false);
  });

  it('Seed now works with the AI DJ off', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ recommendations: [song('ai-x')] })));
    useAudioStore.setState({ playlist: [song('a'), song('b'), song('c'), song('d')], currentSongIndex: 0, aiDJEnabled: false });
    await useAudioStore.getState().seedQueueWithRecommendations();
    expect(useAudioStore.getState().playlist.map((s) => s.id)).toContain('ai-x');
  });

  it('keeps songs added while it waited', async () => {
    let answer: (() => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ recommendations: [song('ai-x')] })));
    }));
    useAudioStore.setState({ playlist: [song('a'), song('b'), song('c'), song('d')], currentSongIndex: 0 });

    const done = useAudioStore.getState().seedQueueWithRecommendations();
    await Promise.resolve();
    // The AI DJ's top-up (or you) adds a song meanwhile
    useAudioStore.setState({ playlist: [...useAudioStore.getState().playlist, song('late')] });
    answer?.();
    await done;
    const ids = useAudioStore.getState().playlist.map((s) => s.id);
    expect(ids).toContain('late');
    expect(ids).toContain('ai-x');
  });
});
