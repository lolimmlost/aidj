import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { useAudioStore } from '../audio';
import { usePreferencesStore } from '../preferences';

const song = (id: string): Song => ({ id, name: id, title: id, artist: `artist ${id}`, albumId: 'al', duration: 200, track: 1, url: `/s/${id}` }) as Song;

/** A refill asked for a short queue, answered after `meanwhile` ran. */
async function refill(meanwhile: () => void) {
  let answer = () => {};
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => String(url).includes('ai-dj/recommendations')
    ? new Promise((resolve) => { answer = () => resolve(new Response(JSON.stringify({ recommendations: [song('ai-1')], skipAutoRefresh: true }))); })
    : Promise.resolve(new Response('{}')));
  const done = useAudioStore.getState().monitorQueueForAIDJ();
  meanwhile();
  answer();
  await done;
}

describe('AI DJ refill answered late', () => {
  beforeEach(() => {
    const p = usePreferencesStore.getState().preferences;
    usePreferencesStore.setState({
      preferences: { ...p, recommendationSettings: { ...p.recommendationSettings, aiEnabled: true, aiDJEnabled: true, aiDJQueueThreshold: 2 } },
    });
    useAudioStore.setState({
      playlist: [song('a'), song('b')], currentSongIndex: 0, aiDJEnabled: true, aiDJIsLoading: false,
      aiDJLastQueueTime: 0, aiDJUserActionInProgress: false, songsPlayedSinceLastRec: 0, aiQueuedSongIds: new Set(),
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('adds to a queue that is still low', async () => {
    await refill(() => {});
    expect(useAudioStore.getState().playlist.map((s) => s.id)).toEqual(['a', 'b', 'ai-1']);
  });

  it("doesn't put the picks at the end of a long list started meanwhile", async () => {
    const long = Array.from({ length: 351 }, (_, i) => song(`l${i}`));
    await refill(() => useAudioStore.setState({ playlist: long, currentSongIndex: 0 }));
    const st = useAudioStore.getState();
    expect(st.playlist).toHaveLength(351);
    expect(st.aiQueuedSongIds.has('ai-1')).toBe(false);
    expect(st.aiDJIsLoading).toBe(false);
  });

  it("drops a drip pick made for a song that isn't in the queue any more", async () => {
    useAudioStore.setState({ playlist: ['a', 'b', 'c', 'd', 'e'].map(song), songsPlayedSinceLastRec: 5 });
    await refill(() => useAudioStore.setState({ playlist: ['x', 'y', 'z'].map(song), currentSongIndex: 0 }));
    expect(useAudioStore.getState().playlist.map((s) => s.id)).toEqual(['x', 'y', 'z']);
  });

  /** More like this for b, answered after `meanwhile` ran. */
  async function nudge(meanwhile: () => void) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (!String(url).includes('ai-dj/recommendations')) return new Response('{}');
      meanwhile();
      return new Response(JSON.stringify({ recommendations: [song('sim')] }));
    });
    useAudioStore.setState({ playlist: ['a', 'b', 'c', 'd'].map(song), currentSongIndex: 1 });
    await useAudioStore.getState().nudgeMoreLikeThis();
    return useAudioStore.getState();
  }

  it('More like this keeps the song playing when the queue moved on meanwhile', async () => {
    const st = await nudge(() => useAudioStore.setState({ currentSongIndex: 2 }));
    expect(st.playlist[st.currentSongIndex].id).toBe('c');
    expect(st.playlist.findIndex((s) => s.id === 'sim')).toBeGreaterThan(2);
  });

  it("More like this doesn't bring back a queue you replaced meanwhile", async () => {
    const st = await nudge(() => useAudioStore.setState({ playlist: ['x', 'y'].map(song), currentSongIndex: 0 }));
    expect(st.playlist.map((s) => s.id)).toEqual(['x', 'y']);
    expect(st.aiDJIsLoading).toBe(false);
  });
});
