import { describe, it, expect, afterEach, vi } from 'vitest';
import { useAudioStore } from '../audio';
import { RESTART_CURRENT_EVENT } from '@/lib/player/previous';
import type { Song } from '@/lib/types/song';

const songs = ['a', 'b', 'c'].map((id) => ({ id, title: id, artist: 'X', album: 'Y', duration: 180, path: `/${id}` })) as unknown as Song[];

describe('previousSong', () => {
  const restarts = vi.fn();
  afterEach(() => {
    window.removeEventListener(RESTART_CURRENT_EVENT, restarts);
    restarts.mockReset();
  });

  it('restarts the first song instead of jumping to the last one when repeat-all is off', () => {
    window.addEventListener(RESTART_CURRENT_EVENT, restarts);
    for (const repeatMode of ['off', 'one'] as const) {
      useAudioStore.setState({ playlist: songs, currentSongIndex: 0, repeatMode });
      useAudioStore.getState().previousSong();
      expect(useAudioStore.getState().currentSongIndex).toBe(0);
    }
    expect(restarts).toHaveBeenCalledTimes(2);
  });

  it('goes back a song, and wraps to the last one only on repeat-all', () => {
    useAudioStore.setState({ playlist: songs, currentSongIndex: 2, repeatMode: 'off' });
    useAudioStore.getState().previousSong();
    expect(useAudioStore.getState().currentSongIndex).toBe(1);
    useAudioStore.setState({ currentSongIndex: 0, repeatMode: 'all' });
    useAudioStore.getState().previousSong();
    expect(useAudioStore.getState().currentSongIndex).toBe(2);
  });
});
