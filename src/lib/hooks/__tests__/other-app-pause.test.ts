import { describe, it, expect } from 'vitest';
import { INTERRUPT_SETTLE_MS, otherAppPauseVerdict, type OtherAppPauseState } from '@/lib/hooks/useMediaSession';

// The iPhone log, 2026-12-06: page hidden 18:47:10.5 (8 ms Web Audio interrupt at 18:47:10.6), YouTube
// short paused deck A at 47.3 s at 18:47:17.9; nothing marked it, so coming back restarted the song.
const youtubeShort: OtherAppPauseState = {
  hidden: true,
  deckPaused: true,
  deckEnded: false,
  deckFailed: false,
  deckReadyState: 4,
  deckTime: 47.3,
  storePlaying: true,
  ourPause: false,
  lastInterruptAt: 10_600,
  now: 19_400, // the check, 1.5 s after the pause
};

describe('another app taking the audio', () => {
  it('honors the pause a YouTube short causes', () => {
    expect(otherAppPauseVerdict(youtubeShort)).toBe('honor');
  });

  it('waits out a Web Audio interruption that is still settling (#176)', () => {
    const s = { ...youtubeShort, lastInterruptAt: 18_000 };
    expect(otherAppPauseVerdict(s)).toBe('wait');
    expect(otherAppPauseVerdict({ ...s, now: 18_000 + INTERRUPT_SETTLE_MS })).toBe('honor');
  });

  it('leaves alone pauses that are not another app', () => {
    expect(otherAppPauseVerdict({ ...youtubeShort, deckPaused: false })).toBe('ignore'); // came back by itself
    expect(otherAppPauseVerdict({ ...youtubeShort, storePlaying: false })).toBe('ignore'); // the person paused
    expect(otherAppPauseVerdict({ ...youtubeShort, hidden: false })).toBe('ignore'); // app is on screen
    expect(otherAppPauseVerdict({ ...youtubeShort, ourPause: true })).toBe('ignore'); // crossfade / speaker / Lab
    expect(otherAppPauseVerdict({ ...youtubeShort, deckEnded: true })).toBe('ignore'); // song ended
    expect(otherAppPauseVerdict({ ...youtubeShort, deckFailed: true })).toBe('ignore');
    expect(otherAppPauseVerdict({ ...youtubeShort, deckReadyState: 1 })).toBe('ignore'); // next song loading
    expect(otherAppPauseVerdict({ ...youtubeShort, deckTime: 0 })).toBe('ignore');
  });
});
