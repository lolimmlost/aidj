// @vitest-environment jsdom
/** Slow or dead (#422)? What the browsers show of a song on its way was measured with a slow server, see deck-download.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_BYTE_MS, NEXT_BYTE_MS, SAFARI_MS, believedUntil, isArriving, noteDownload } from '../deck-download';

/** Nothing but networkState, until there is something to play: `buffered` is empty too. */
const deck = (over: Record<string, unknown> = {}) => ({
  src: 'https://aidj.example/api/navidrome/stream/47YQWZ?x=1', networkState: 2, readyState: 0, error: null, buffered: { length: 0 }, ...over,
}) as unknown as HTMLMediaElement;
const asked = (d: HTMLMediaElement) => noteDownload({ type: 'loadstart', currentTarget: d });
const got = (d: HTMLMediaElement) => noteDownload({ type: 'progress', currentTarget: d });
const browser = (vendor: string) => vi.spyOn(navigator, 'vendor', 'get').mockReturnValue(vendor);
const CHROMIUM = 'Google Inc.', FIREFOX = '', SAFARI = 'Apple Computer, Inc.';
/** Believed for just so long from now. */
const expectFor = (d: HTMLMediaElement, ms: number, opts = {}) => {
  vi.advanceTimersByTime(ms - 1);
  expect(isArriving(d, opts)).toBe(true);
  vi.advanceTimersByTime(1);
  expect(isArriving(d, opts)).toBe(false);
};

beforeEach(() => { vi.useFakeTimers(); browser(CHROMIUM); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe.each([['Chromium', CHROMIUM], ['Firefox', FIREFOX]])('a song on its way in %s', (_name, vendor) => {
  beforeEach(() => { browser(vendor); });

  it('has 15 s for its first byte', () => {
    const d = deck();
    asked(d);
    expectFor(d, FIRST_BYTE_MS);
  });

  it('is believed as long as bytes come, and for 5 s after the last one', () => {
    const d = deck();
    for (let i = 0; i < 300; i++) { got(d); vi.advanceTimersByTime(400); expect(isArriving(d)).toBe(true); }
    got(d);
    expectFor(d, NEXT_BYTE_MS);
  });

  it('shows by itself what came while the page was away', () => {
    const d = deck();
    got(d);
    expect(isArriving(d, { awayMs: 60_000 })).toBe(true);
  });
});

describe('a song on its way in Safari', () => {
  beforeEach(() => { browser(SAFARI); });

  it.each([
    ['nothing yet: it shows nothing, but reports a dead connection by itself', 0, SAFARI_MS[0]],
    ['its header, but no sound yet', 1, SAFARI_MS[1]],
    ['too little to go on', 2, SAFARI_MS[2]],
    ['a reserve that it collects, standing still', 3, SAFARI_MS[2]],
  ])('%s', (_name, readyState, ms) => {
    const d = deck({ readyState });
    got(d);
    expectFor(d, ms);
  });

  it('after a look at another app: iOS may have cut the connection', () => {
    const d = deck();
    asked(d);
    vi.advanceTimersByTime(20_000);
    expect(isArriving(d, { awayMs: 1500 })).toBe(true);
    expect(isArriving(d, { awayMs: NEXT_BYTE_MS })).toBe(false);
  });
});

it('is asked about one song: another one on the deck does not count', () => {
  const d = deck();
  got(d);
  expect(isArriving(d, { songId: '47YQWZ' })).toBe(true);
  expect(isArriving(d, { songId: 'another' })).toBe(false);
});

describe('no song on its way', () => {
  it.each([
    ['it has enough to play on', { readyState: 3 }],
    ['it has all of it', { readyState: 4, networkState: 1 }],
    ['the browser has stopped fetching', { networkState: 1 }],
    ['it failed', { networkState: 3 }],
    ['it broke off', { error: { code: 2 } }],
    ['it is the silent clip', { src: 'data:audio/mp3;base64,AAAA' }],
    ['it has no song', { src: '' }],
  ])('%s', (_name, over) => {
    const d = deck(over);
    got(d);
    expect(believedUntil(d)).toBeNull();
    expect(isArriving(d)).toBe(false);
  });

  it('in Safari that it can play to the end counts, and nothing less', () => {
    browser(SAFARI);
    const d = deck({ readyState: 4 });
    got(d);
    expect(believedUntil(d)).toBeNull();
  });

  it('there is no deck, or nothing was ever heard of it', () => {
    expect(isArriving(null)).toBe(false);
    expect(isArriving(deck())).toBe(false);
  });
});
