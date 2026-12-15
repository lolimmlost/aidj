// @vitest-environment jsdom
/**
 * 2026-12-14 (iPhone, page 6j67bw): a crossfade started in the background; the outgoing song ended
 * 0.8 s before the crossfade completed and the user opened the app right then. The visibility check
 * saw the active (outgoing) deck at its end, called nextSong(), aborted the crossfade and reloaded
 * the new song from 0:00.
 */
import { describe, it, expect } from 'vitest';
import { shouldAdvanceEndedSong } from '../usePlaybackStateSync';

const deck = (paused: boolean, currentTime: number) => ({
  paused,
  currentTime,
  src: 'https://music.example/api/navidrome/stream/song-2',
});

describe('shouldAdvanceEndedSong', () => {
  it('advances when no crossfade is running (iOS missed the ended event)', () => {
    expect(shouldAdvanceEndedSong(false, deck(true, 0))).toBe(true);
  });

  it('leaves a running crossfade to finish when the next song is already playing', () => {
    expect(shouldAdvanceEndedSong(true, deck(false, 10.4))).toBe(false);
  });

  it('still advances when the crossfade stalled and the incoming deck is not playing', () => {
    expect(shouldAdvanceEndedSong(true, deck(true, 0))).toBe(true);
    expect(shouldAdvanceEndedSong(true, null)).toBe(true);
    expect(shouldAdvanceEndedSong(true, { paused: false, currentTime: 3, src: '' })).toBe(true);
  });
});
