// @vitest-environment jsdom
/**
 * A song that is slow to arrive (#422) is left alone, and one whose connection has died is started over. The decks
 * here show what the browsers do (see deck-download.ts): until there is something to play, nothing but networkState
 * and a `progress` event with every few bytes.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/toast', () => ({ toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

import { useAudioStore } from '@/lib/stores/audio';
import { releaseAudio } from '@/lib/utils/audio-owner';
import { noteDownload } from '@/lib/utils/deck-download';
import { useDeckEventHandlers } from '../useDeckEventHandlers';
import { usePlaybackStateSync } from '../usePlaybackStateSync';
import { useStallRecovery } from '../useStallRecovery';

function fakeDeck(over: Record<string, unknown> = {}) {
  const deck = Object.assign(new EventTarget(), {
    src: 'https://music.example/api/navidrome/stream/slow-song', currentTime: 0, duration: NaN, paused: true, ended: false,
    readyState: 0, networkState: 2, error: null, buffered: { length: 0, end: () => 0 },
    // It settles when there is something to play, and here that never happens.
    play: vi.fn(() => { deck.paused = false; return new Promise<void>(() => {}); }),
    pause: vi.fn(() => { deck.paused = true; }),
    load: vi.fn(() => { asked(deck); }),
  }, over);
  return deck;
}
type Deck = ReturnType<typeof fakeDeck>;
const el = (deck: Deck) => deck as unknown as HTMLAudioElement;
const asked = (deck: Deck) => noteDownload({ type: 'loadstart', currentTarget: el(deck) });
const sign = (deck: Deck) => noteDownload({ type: 'progress', currentTarget: el(deck) });
const wait = (s: number) => act(async () => { await vi.advanceTimersByTimeAsync(s * 1000); });
/** A few bytes every 0.4 s, for so many seconds. */
const arrive = async (deck: Deck, s: number) => { for (let t = 0; t < s; t += 0.4) { sign(deck); await wait(0.4); } };

function watchdog(deck: Deck) {
  const onMaxAttemptsReached = vi.fn();
  const { result } = renderHook(() => useStallRecovery({ getActiveDeck: () => el(deck), crossfadeInProgressRef: { current: false }, onMaxAttemptsReached, resumeContext: async () => true }));
  return { rescue: result, onMaxAttemptsReached };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Google Inc.');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  releaseAudio();
  useAudioStore.setState({ isPlaying: true, wasPlayingBeforeUnload: false, _userPauseAt: 0, playlist: [], currentSongIndex: -1 });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the watchdog', () => {
  it.each([['that never started', true], ['after Pause and Play were tapped', false]])('leaves a song alone that crawls in for two minutes, %s', async (_name, paused) => {
    const deck = fakeDeck({ paused });
    const { rescue, onMaxAttemptsReached } = watchdog(deck);
    await arrive(deck, 120);
    expect(deck.play).not.toHaveBeenCalled();
    expect(deck.load).not.toHaveBeenCalled();
    expect(rescue.current.recoveryAttemptRef.current).toBe(0);
    expect(onMaxAttemptsReached).not.toHaveBeenCalled();
  });

  it.each([['that never started', true], ['after Pause and Play were tapped', false]])('starts it over when nothing more comes, %s', async (_name, paused) => {
    const deck = fakeDeck({ paused });
    watchdog(deck);
    await arrive(deck, 30);
    await wait(12);
    expect(deck.load).not.toHaveBeenCalled();
    await wait(9);
    expect(deck.load).toHaveBeenCalledTimes(1);
  });

  it('asks for it again and again as long as nothing comes, and never skips it: the next one would not come either', async () => {
    const deck = fakeDeck({ paused: true });
    const { onMaxAttemptsReached } = watchdog(deck);
    asked(deck);
    await wait(28); // 15 s for the first byte, and the two milder steps
    expect(deck.load).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 8; i++) { sign(deck); await wait(22); } // a few bytes each time, and then nothing again
    expect(deck.load.mock.calls.length).toBeGreaterThanOrEqual(8);
    expect(deck.load.mock.calls.length).toBeLessThanOrEqual(12);
    expect(onMaxAttemptsReached).not.toHaveBeenCalled();
  });

  it('but does skip one that starts again each time and stops at the same place', async () => {
    const deck = fakeDeck({ paused: false, readyState: 2, currentTime: 60, duration: 186, buffered: { length: 1, end: () => 60 } });
    deck.play = vi.fn(async () => { deck.paused = false; });
    deck.load = vi.fn(() => { asked(deck); setTimeout(() => { Object.assign(deck, { readyState: 2 }); deck.dispatchEvent(new Event('canplay')); }, 500); });
    const { onMaxAttemptsReached } = watchdog(deck);
    sign(deck);
    await wait(40);
    expect(deck.load).toHaveBeenCalledTimes(1);
    expect(onMaxAttemptsReached).toHaveBeenCalledTimes(1);
  });

  it('leaves Safari alone while it collects a reserve in the middle of a song', async () => {
    vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Apple Computer, Inc.');
    const deck = fakeDeck({ paused: false, readyState: 3, currentTime: 17.9, duration: 186, buffered: { length: 1, end: () => 30 } });
    const { rescue, onMaxAttemptsReached } = watchdog(deck);
    for (let i = 0; i < 12; i++) { sign(deck); await wait(16); } // that is how seldom it says something at 3 KB/s
    expect(deck.currentTime).toBe(17.9);
    expect(deck.load).not.toHaveBeenCalled();
    expect(rescue.current.recoveryAttemptRef.current).toBe(0);
    expect(onMaxAttemptsReached).not.toHaveBeenCalled();
  });

  it('does not jump back while the middle of a song crawls in', async () => {
    const deck = fakeDeck({ paused: false, readyState: 2, currentTime: 8.2, duration: 186, buffered: { length: 1, end: () => 9.5 } });
    const { rescue } = watchdog(deck);
    await arrive(deck, 60);
    expect(deck.currentTime).toBe(8.2);
    expect(rescue.current.recoveryAttemptRef.current).toBe(0);
  });

  it('helps a song that has enough to play and stands still, also while the rest still comes', async () => {
    const deck = fakeDeck({ paused: false, readyState: 4, currentTime: 30, duration: 186, buffered: { length: 1, end: () => 90 }, play: vi.fn(async () => {}) });
    const { rescue } = watchdog(deck);
    await arrive(deck, 9);
    expect(rescue.current.recoveryAttemptRef.current).toBe(1);
    await arrive(deck, 12);
    expect(deck.load).toHaveBeenCalled();
  });

  /** In the middle of a song nothing more comes, and it is started over. */
  async function startedOver() {
    const deck = fakeDeck({ paused: false, readyState: 2, currentTime: 100, duration: 186, buffered: { length: 1, end: () => 100 }, play: vi.fn(async () => { deck.paused = false; }) });
    deck.load = vi.fn(() => { Object.assign(deck, { readyState: 0, currentTime: 0 }); asked(deck); });
    const hooks = watchdog(deck);
    sign(deck);
    for (let s = 0; s < 40 && !deck.load.mock.calls.length; s++) await wait(1);
    expect(deck.load).toHaveBeenCalledTimes(1);
    return { deck, ...hooks };
  }

  it('goes on at its place after that, however slowly the song comes then', async () => {
    const { deck, onMaxAttemptsReached } = await startedOver();
    await arrive(deck, 40);
    deck.readyState = 4;
    deck.dispatchEvent(new Event('canplay'));
    await wait(0.1);
    expect(deck.currentTime).toBe(92); // 100, and the steps back 3 s and 5 s
    expect(deck.paused).toBe(false);
    expect(onMaxAttemptsReached).not.toHaveBeenCalled();
  });

  it('but stays paused when Pause was tapped meanwhile', async () => {
    const { deck } = await startedOver();
    await arrive(deck, 5);
    act(() => useAudioStore.setState({ isPlaying: false }));
    await arrive(deck, 5);
    deck.readyState = 4;
    deck.dispatchEvent(new Event('canplay'));
    await wait(0.1);
    expect(deck.currentTime).toBe(92); // 100, and the steps back 3 s and 5 s
    expect(deck.paused).toBe(true);
  });

  it('and does not take the next song there, when that one was picked meanwhile', async () => {
    const { deck } = await startedOver();
    await arrive(deck, 5);
    Object.assign(deck, { src: 'https://music.example/api/navidrome/stream/next-song', readyState: 4 });
    deck.dispatchEvent(new Event('canplay'));
    await wait(0.1);
    expect(deck.currentTime).toBe(0);
  });

  it('a rescue asked for from elsewhere is only a Play while the song arrives, however often', async () => {
    const deck = fakeDeck({ paused: false, readyState: 2, currentTime: 8.2, duration: 186, play: vi.fn(async () => {}) });
    const { rescue, onMaxAttemptsReached } = watchdog(deck);
    for (let i = 0; i < 6; i++) { sign(deck); await act(async () => { await rescue.current.attemptStallRecovery(el(deck), 'visibility-stall'); }); }
    expect(deck.play).toHaveBeenCalledTimes(6);
    expect(deck.currentTime).toBe(8.2);
    expect(deck.load).not.toHaveBeenCalled();
    expect(onMaxAttemptsReached).not.toHaveBeenCalled();
  });
});

describe('coming back to the page', () => {
  function page(deck: Deck) {
    const idle = fakeDeck({ src: '', networkState: 0 });
    renderHook(() => usePlaybackStateSync({
      deckARef: { current: el(deck) }, deckBRef: { current: el(idle) }, activeDeckRef: { current: 'A' }, lastProgressTimeRef: { current: 0 }, lastProgressValueRef: { current: 0 },
      currentSongIdRef: { current: 'slow-song' }, isPlaying: true, getActiveDeck: () => el(deck), checkAndResumeAudioContext: async () => true, attemptStallRecovery: async () => true, setActiveDeck: () => true,
    }));
    deck.play.mockClear();
  }
  /** Another app for so many seconds, and back. */
  const lookAway = async (s: number) => {
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(s);
    state.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(0.5);
  };

  it('while the song is on its way: its download goes on, however long that was', async () => {
    const deck = fakeDeck();
    page(deck);
    await arrive(deck, 5);
    await lookAway(1.5);
    const bytes = setInterval(() => sign(deck), 400);
    await lookAway(120);
    clearInterval(bytes);
    expect(deck.load).not.toHaveBeenCalled();
  });

  it('when nothing comes any more: it is loaded again', async () => {
    const deck = fakeDeck();
    page(deck);
    await arrive(deck, 5);
    await lookAway(30);
    expect(deck.load).toHaveBeenCalledTimes(1);
    expect(deck.play).toHaveBeenCalled();
  });

  it('in Safari, which shows nothing: a quick look away changes nothing, after a longer one it is loaded again', async () => {
    vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Apple Computer, Inc.');
    const deck = fakeDeck();
    page(deck);
    asked(deck);
    await wait(10);
    await lookAway(1.5);
    expect(deck.load).not.toHaveBeenCalled();
    await lookAway(20);
    expect(deck.load).toHaveBeenCalledTimes(1);
  });
});

it('a song that is loaded again keeps its place until it is there: it says 0:00 meanwhile', () => {
  const deck = fakeDeck({ readyState: 4, networkState: 1, currentTime: 42, duration: 186, paused: false }), idle = fakeDeck({ src: '', networkState: 0 });
  const setCurrentTime = vi.fn(), ref = <T,>(current: T) => ({ current }), no = () => {};
  renderHook(() => useDeckEventHandlers({
    deckARef: ref(el(deck)), deckBRef: ref(el(idle)), activeDeckRef: ref('A'), setActiveDeck: () => true, crossfadeInProgressRef: ref(false), crossfadeAbortedAtRef: ref(0),
    currentSongIdRef: ref('slow-song'), playbackSnapshotRef: ref({ currentTime: 0, duration: 0, songId: null }), scrobbleThresholdReachedRef: ref(true), hasScrobbledRef: ref(true),
    lastProgressTimeRef: ref(0), lastProgressValueRef: ref(0), setCurrentTime, setDuration: no, setIsLoading: no, nextSong: no, currentSong: undefined, currentSongIndex: 0, playlist: [], volume: 1,
    startCrossfade: no, attemptStallRecovery: async () => true, webAudioInitialized: true, setMasterVolume: no, getActiveDeck: () => el(deck), queryClient: {}, recordListeningHistory: no,
  } as never));
  const tick = () => act(() => { deck.dispatchEvent(new Event('timeupdate')); });
  tick();
  expect(setCurrentTime.mock.calls).toEqual([[42]]);
  Object.assign(deck, { readyState: 0, networkState: 2, currentTime: 0, paused: true }); // load()
  tick();
  Object.assign(deck, { readyState: 4, currentTime: 37, paused: false });
  tick();
  expect(setCurrentTime.mock.calls).toEqual([[42], [37]]);
});
