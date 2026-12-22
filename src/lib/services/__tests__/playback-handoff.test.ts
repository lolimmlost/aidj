/**
 * #584: a transfer restarted the song at 0:00 on the new device. The receiver
 * now picks the best position it has and seeks the deck before playing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  CORRECTION_THRESHOLD_MS,
  HANDOFF_TTL_MS,
  followedPosition,
  markTransferStarted,
  noteSourceHandoff,
  parseHandoff,
  playStampAfter,
  registerHandoffSeekApplier,
  requestHandoffSeek,
  resetHandoffState,
  resolveTransferPosition,
  takeOverAt,
  takePendingHandoffSeek,
  takeRecentHandoff,
  type HeardDevice,
  type TransferPositionInput,
} from '../playback-handoff';

const NOW = Date.parse('2026-12-11T01:29:54.000Z');

const base = (over: Partial<TransferPositionInput> = {}): TransferPositionInput => ({
  songId: 'song-28',
  durationMs: 200_000,
  handoff: null,
  payload: null,
  serverPositionMs: 0,
  serverPositionUpdatedAt: '2026-12-11T01:29:49.000Z',
  sourceWasPlaying: true,
  now: NOW,
  ...over,
});

beforeEach(() => resetHandoffState());

describe('resolveTransferPosition', () => {
  it('extrapolates a stale stored position while the source was playing (the #584 case)', () => {
    // Desktop pushed 0 ms at the song change 5 s before the pull
    expect(resolveTransferPosition(base())).toEqual({ positionMs: 5_000, source: 'server-extrapolated' });
  });

  it('adds the elapsed time to a fresh stored position: 1:20 stamped 3 s ago is 1:23', () => {
    const r = resolveTransferPosition(base({ serverPositionMs: 80_000, serverPositionUpdatedAt: new Date(NOW - 3_000).toISOString() }));
    expect(r.positionMs).toBe(83_000);
  });

  it('uses the stored position as is when the source was paused', () => {
    const r = resolveTransferPosition(base({ serverPositionMs: 42_000, sourceWasPlaying: false }));
    expect(r).toEqual({ positionMs: 42_000, source: 'server' });
  });

  it('prefers the exact handoff from the source', () => {
    const r = resolveTransferPosition(base({
      handoff: { songId: 'song-28', positionMs: 83_400 },
      payload: { songId: 'song-28', positionMs: 83_000 },
    }));
    expect(r).toEqual({ positionMs: 83_400, source: 'handoff' });
  });

  it('uses the transfer payload when no handoff arrived yet', () => {
    const r = resolveTransferPosition(base({ payload: { songId: 'song-28', positionMs: 83_000 } }));
    expect(r).toEqual({ positionMs: 83_000, source: 'payload' });
  });

  it('ignores a handoff or payload for another song', () => {
    const r = resolveTransferPosition(base({
      handoff: { songId: 'other', positionMs: 10_000 },
      payload: { songId: 'other', positionMs: 10_000 },
    }));
    expect(r.source).toBe('server-extrapolated');
  });

  it('never starts past the end of the song', () => {
    const r = resolveTransferPosition(base({ serverPositionMs: 199_000, durationMs: 200_000 }));
    expect(r.positionMs).toBe(199_000);
    expect(resolveTransferPosition(base({ serverPositionUpdatedAt: '2026-12-10T00:00:00.000Z' })).positionMs).toBe(199_000);
  });

  it('adds nothing for a stamp in the future (clock skew)', () => {
    const r = resolveTransferPosition(base({ serverPositionMs: 30_000, serverPositionUpdatedAt: new Date(NOW + 2_000).toISOString() }));
    expect(r.positionMs).toBe(30_000);
  });

  it('adds nothing when the stamp is missing or unreadable', () => {
    expect(resolveTransferPosition(base({ serverPositionMs: 30_000, serverPositionUpdatedAt: '' })).positionMs).toBe(30_000);
    expect(resolveTransferPosition(base({ serverPositionMs: 30_000, serverPositionUpdatedAt: 'nope' })).positionMs).toBe(30_000);
  });
});

describe('parseHandoff', () => {
  it('accepts a song id and a position', () => {
    expect(parseHandoff({ songId: 'a', positionMs: 1200, targetDeviceId: 'x' })).toEqual({ songId: 'a', positionMs: 1200 });
  });
  it('rejects anything else', () => {
    expect(parseHandoff(null)).toBeNull();
    expect(parseHandoff({ songId: 'a' })).toBeNull();
    expect(parseHandoff({ songId: '', positionMs: 1 })).toBeNull();
    expect(parseHandoff({ songId: 'a', positionMs: -1 })).toBeNull();
    expect(parseHandoff({ songId: 'a', positionMs: Number.NaN })).toBeNull();
  });
});

describe('source handoff timing', () => {
  it('a handoff that arrives before the receiver starts is used once', () => {
    expect(noteSourceHandoff({ songId: 'a', positionMs: 5_000 }, NOW)).toBeNull();
    expect(takeRecentHandoff('a', NOW + 300)).toEqual({ songId: 'a', positionMs: 5_000 });
    expect(takeRecentHandoff('a', NOW + 400)).toBeNull();
  });

  it('an old or mismatched handoff is not used', () => {
    noteSourceHandoff({ songId: 'a', positionMs: 5_000 }, NOW);
    expect(takeRecentHandoff('b', NOW)).toBeNull();
    expect(takeRecentHandoff('a', NOW + HANDOFF_TTL_MS + 1)).toBeNull();
  });

  it('a late handoff corrects an estimated start that was off by more than the threshold', () => {
    markTransferStarted('a', { positionMs: 5_000, source: 'server-extrapolated' }, NOW);
    // The source had actually been seeked to 1:00
    expect(noteSourceHandoff({ songId: 'a', positionMs: 60_000 }, NOW + 400)).toBe(-55_000);
    // Only once
    expect(noteSourceHandoff({ songId: 'a', positionMs: 60_000 }, NOW + 500)).toBeNull();
  });

  it('a late handoff within the threshold leaves the audio alone', () => {
    markTransferStarted('a', { positionMs: 5_000, source: 'server-extrapolated' }, NOW);
    expect(noteSourceHandoff({ songId: 'a', positionMs: 5_000 + CORRECTION_THRESHOLD_MS - 100 }, NOW + 400)).toBeNull();
  });

  it('an exact start is never corrected', () => {
    markTransferStarted('a', { positionMs: 5_000, source: 'handoff' }, NOW);
    expect(noteSourceHandoff({ songId: 'a', positionMs: 60_000 }, NOW + 400)).toBeNull();
  });

  it('a source that played on until it heard us is compared with where we are by then', () => {
    markTransferStarted('a', { positionMs: 60_000, source: 'server-extrapolated' }, NOW, { sourcePlaysOn: true });
    expect(noteSourceHandoff({ songId: 'a', positionMs: 66_000 }, NOW + 6_000)).toBeNull(); // both 6 s further
    markTransferStarted('a', { positionMs: 60_000, source: 'server-extrapolated' }, NOW, { sourcePlaysOn: true });
    expect(noteSourceHandoff({ songId: 'a', positionMs: 96_000 }, NOW + 6_000)).toBe(-30_000); // it had been seeked
  });
});

describe('Play here: where the device we follow is now', () => {
  const heard = (over: Partial<HeardDevice> = {}): HeardDevice => ({ isPlaying: true, songId: 'a', currentPositionMs: 9_000, updatedAt: NOW, ...over });
  const a = { id: 'a', duration: 200 };

  it('adds the time since we heard from it: 0:09 heard 53 s ago is 1:02', () => {
    expect(followedPosition(heard(), a, NOW + 53_000)?.positionMs).toBe(62_000);
  });

  it('stays within the song', () => {
    expect(followedPosition(heard(), a, NOW + 600_000)?.positionMs).toBe(199_000);
  });

  it("is unknown when it is paused, plays another song, or hasn't said where it is", () => {
    expect(followedPosition(heard({ isPlaying: false }), a, NOW)).toBeNull();
    expect(followedPosition(heard({ songId: 'b' }), a, NOW)).toBeNull();
    expect(followedPosition(heard({ currentPositionMs: undefined }), a, NOW)).toBeNull();
    expect(followedPosition(null, a, NOW)).toBeNull();
    expect(followedPosition(heard(), undefined, NOW)).toBeNull();
  });

  it('seeks there, and leaves room for its exact position', () => {
    const applier = vi.fn(() => true);
    registerHandoffSeekApplier(applier);
    expect(takeOverAt(heard(), a, NOW + 53_000)).toBe(62);
    expect(applier).toHaveBeenCalledWith({ songId: 'a', positionSec: 62 });
    expect(noteSourceHandoff({ songId: 'a', positionMs: 70_000 }, NOW + 53_000)).toBe(-8_000);
  });

  it('a place you picked here while following is not corrected', () => {
    expect(takeOverAt(heard({ currentPositionMs: 120_000, chosenHere: true }), a, NOW)).toBe(120);
    expect(noteSourceHandoff({ songId: 'a', positionMs: 62_000 }, NOW + 200)).toBeNull();
  });
});

describe('when music started here, for the devices that compare it', () => {
  it('is now, also after a play that is older', () => {
    expect(playStampAfter(null, NOW)).toBe(new Date(NOW).toISOString());
    expect(playStampAfter({ isPlaying: true, playStateUpdatedAt: new Date(NOW - 60_000).toISOString() }, NOW)).toBe(new Date(NOW).toISOString());
  });

  it('is just after the play it takes over from when that clock runs ahead', () => {
    const ahead = NOW + 300_000;
    expect(playStampAfter({ isPlaying: true, playStateUpdatedAt: new Date(ahead).toISOString() }, NOW)).toBe(new Date(ahead + 1).toISOString());
  });
});

describe('deck seek bridge', () => {
  it('seeks right away when the deck has the song', () => {
    const applier = vi.fn(() => true);
    registerHandoffSeekApplier(applier);
    requestHandoffSeek({ songId: 'a', positionSec: 83 }, NOW);
    expect(applier).toHaveBeenCalledWith({ songId: 'a', positionSec: 83 });
    expect(takePendingHandoffSeek('a', NOW)).toBeNull();
  });

  it('waits for the song to load when the deck does not have it yet', () => {
    registerHandoffSeekApplier(() => false);
    requestHandoffSeek({ songId: 'a', positionSec: 83 }, NOW);
    expect(takePendingHandoffSeek('b', NOW)).toBeNull();
    expect(takePendingHandoffSeek('a', NOW + 1_000)).toBe(83);
    expect(takePendingHandoffSeek('a', NOW + 1_000)).toBeNull();
  });

  it('drops a pending seek that is too old', () => {
    requestHandoffSeek({ songId: 'a', positionSec: 83 }, NOW);
    expect(takePendingHandoffSeek('a', NOW + HANDOFF_TTL_MS + 1)).toBeNull();
  });

  it('a correction updates a seek that has not reached the deck yet', () => {
    registerHandoffSeekApplier(() => false);
    requestHandoffSeek({ songId: 'a', positionSec: 5 }, NOW);
    requestHandoffSeek({ songId: 'a', shiftSec: -55 }, NOW + 100);
    expect(takePendingHandoffSeek('a', NOW + 200)).toBe(60);
  });

  it('a correction goes to the deck when nothing is pending', () => {
    const applier = vi.fn(() => true);
    registerHandoffSeekApplier(applier);
    requestHandoffSeek({ songId: 'a', shiftSec: 2 }, NOW);
    expect(applier).toHaveBeenCalledWith({ songId: 'a', shiftSec: 2 });
  });

  it('unregistering only removes the same applier', () => {
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    const off1 = registerHandoffSeekApplier(first);
    registerHandoffSeekApplier(second);
    off1();
    requestHandoffSeek({ songId: 'a', positionSec: 1 }, NOW);
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });
});
