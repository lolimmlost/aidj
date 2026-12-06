import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { isReleasedCopy, releaseReplacedCopy, resetReleasedCopy } from '../replaced-copy';
import { replacedCopies } from '../playback-websocket';
import { BOUNCE_MS, REPEAT_PAUSE_MS, isBouncedPlay, isRepeatPause } from '@/lib/hooks/useMediaSession';

// ---- server: which sockets hear `replaced` (#445) ----
type Sock = { device?: string; page?: string };
const sock = (device?: string, page?: string) => ({ device, page }) as unknown as WebSocket;
const ids = { device: (w: WebSocket) => (w as unknown as Sock).device, page: (w: WebSocket) => (w as unknown as Sock).page };

describe('replacedCopies (server)', () => {
  it('a new copy on the same device replaces the older one, not other devices or other users', () => {
    const seen = new Map<string, number>();
    const old = sock('phone', 'e5nlha');
    const laptop = sock('laptop', 'aaaaaa');
    expect(replacedCopies([old], old, 'u1', ids, seen, 1000)).toEqual([]);
    expect(replacedCopies([old, laptop], laptop, 'u1', ids, seen, 2000)).toEqual([]);
    const fresh = sock('phone', 'm8r8tc');
    expect(replacedCopies([old, laptop, fresh], fresh, 'u1', ids, seen, 3000)).toEqual([{ socket: old, byPage: 'm8r8tc' }]);
    // same device id under another user: separate
    const other = sock('phone', 'zzzzzz');
    expect(replacedCopies([other], other, 'u2', ids, seen, 4000)).toEqual([]);
  });

  it('an old copy reconnecting after the new one opened is told itself', () => {
    const seen = new Map<string, number>();
    const old1 = sock('phone', 'e5nlha');
    replacedCopies([old1], old1, 'u1', ids, seen, 1000);
    const fresh = sock('phone', 'm8r8tc');
    replacedCopies([fresh], fresh, 'u1', ids, seen, 2000); // the old socket had dropped meanwhile
    const old2 = sock('phone', 'e5nlha'); // the old copy's new socket
    expect(replacedCopies([fresh, old2], old2, 'u1', ids, seen, 3000)).toEqual([{ socket: old2, byPage: 'm8r8tc' }]);
  });

  it('the same copy reconnecting never replaces itself', () => {
    const seen = new Map<string, number>();
    const a = sock('phone', 'm8r8tc');
    replacedCopies([a], a, 'u1', ids, seen, 1000);
    const b = sock('phone', 'm8r8tc');
    expect(replacedCopies([a, b], b, 'u1', ids, seen, 2000)).toEqual([]);
  });

  it('sockets without a device or page id are left alone, and old entries are pruned', () => {
    const seen = new Map<string, number>([['u1|phone|ancient', 0]]);
    const a = sock('phone', undefined);
    expect(replacedCopies([a], a, 'u1', ids, seen, 1000)).toEqual([]);
    const b = sock('phone', 'm8r8tc');
    replacedCopies([b], b, 'u1', ids, seen, 2 * 24 * 3600 * 1000);
    expect(seen.has('u1|phone|ancient')).toBe(false);
  });
});

// ---- client: a paused old copy lets go ----
const audio = (paused = true) => {
  const a = document.createElement('audio');
  Object.defineProperty(a, 'paused', { get: () => paused, configurable: true });
  a.setAttribute('src', 'https://example.test/s.mp3');
  vi.spyOn(a, 'pause').mockImplementation(() => {});
  vi.spyOn(a, 'load').mockImplementation(() => {});
  return a;
};
const fakeSession = () => ({ metadata: {} as MediaMetadata | null, playbackState: 'paused' as MediaSessionPlaybackState, setActionHandler: vi.fn() });
const fakeDoc = () => {
  let fn: (() => void) | null = null;
  const doc = { visibilityState: 'hidden' as DocumentVisibilityState, addEventListener: (_: string, f: () => void) => (fn = f) };
  return { doc, show: () => ((doc.visibilityState = 'visible'), fn?.()) };
};

describe('releaseReplacedCopy (client)', () => {
  afterEach(() => resetReleasedCopy());

  it('a paused copy empties its players, clears the lock screen, and reloads when shown again', () => {
    const decks = [audio(), audio()];
    const ms = fakeSession();
    const { doc, show } = fakeDoc();
    const reload = vi.fn();
    expect(releaseReplacedCopy('m8r8tc', { isPlaying: () => false, audios: () => decks, mediaSession: ms as unknown as MediaSession, doc: doc as unknown as Document, reload })).toBe(true);
    expect(isReleasedCopy()).toBe(true);
    for (const d of decks) {
      expect(d.hasAttribute('src')).toBe(false);
      expect(d.load).toHaveBeenCalled();
    }
    expect(ms.metadata).toBeNull();
    expect(ms.playbackState).toBe('none');
    expect(ms.setActionHandler).toHaveBeenCalledWith('play', null);
    expect(ms.setActionHandler).toHaveBeenCalledWith('pause', null);
    expect(reload).not.toHaveBeenCalled();
    show();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a copy that is playing keeps going', () => {
    const decks = [audio(false), audio()];
    const ms = fakeSession();
    expect(releaseReplacedCopy('m8r8tc', { isPlaying: () => false, audios: () => decks, mediaSession: ms as unknown as MediaSession })).toBe(false);
    expect(releaseReplacedCopy('m8r8tc', { isPlaying: () => true, audios: () => [audio()], mediaSession: ms as unknown as MediaSession })).toBe(false);
    expect(isReleasedCopy()).toBe(false);
    expect(decks[0].hasAttribute('src')).toBe(true);
    expect(ms.metadata).not.toBeNull();
  });
});

// ---- lock-screen rules ----
describe('lock-screen bounce rules', () => {
  it('a play right after a pause in the background is a bounce (2026-11-30: 0.4 s)', () => {
    expect(isBouncedPlay(10_000, 10_390, true)).toBe(true);
    expect(isBouncedPlay(10_000, 10_000 + BOUNCE_MS + 1, true)).toBe(false);
    expect(isBouncedPlay(10_000, 10_390, false)).toBe(false); // on screen: a real tap
    expect(isBouncedPlay(0, 10_390, true)).toBe(false); // never paused
  });

  it('a second pause within a few seconds counts, even inside the glitch window', () => {
    expect(isRepeatPause(20_000, 20_600)).toBe(true);
    expect(isRepeatPause(20_000, 20_000 + REPEAT_PAUSE_MS + 1)).toBe(false);
    expect(isRepeatPause(0, 20_600)).toBe(false); // the #176 glitch: one stray pause
  });

  it('a pause, a real play, then a stray pause is not a repeat (#176 must stay blocked)', () => {
    // locked iPhone: pause at 0, play at 2 s (plays), iOS stray pause at 2.5 s
    expect(isRepeatPause(20_000, 22_500, 22_000)).toBe(false);
  });

  it('a pause that iOS bounced with a play still makes the next pause a repeat (#445)', () => {
    // pause at 0, bounced play 0.4 s later, the person presses pause again at 2 s
    expect(isRepeatPause(20_000, 22_000, 20_400)).toBe(true);
    // the eaten pause came after the play: a plain double press
    expect(isRepeatPause(21_000, 22_000, 20_000)).toBe(true);
  });
});
