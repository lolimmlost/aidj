import { describe, expect, it } from 'vitest';
import { BufferGrowth, NETWORK_LOADING, bufferedEnd, isStillDownloading } from '../deck-download';

function deck(over: Partial<{ src: string; networkState: number; error: unknown; ends: number[] }> = {}) {
  const ends = over.ends ?? [];
  return {
    src: over.src ?? 'https://aidj.example/api/navidrome/stream/47YQWZ?x=1',
    networkState: over.networkState ?? NETWORK_LOADING,
    error: over.error ?? null,
    buffered: { length: ends.length, end: (i: number) => ends[i] },
  } as unknown as HTMLMediaElement;
}

describe('isStillDownloading (#422)', () => {
  it('a deck fetching this song is downloading', () => {
    expect(isStillDownloading(deck())).toBe(true);
    expect(isStillDownloading(deck(), '47YQWZ')).toBe(true);
  });

  it('not for another song, an idle or failed fetch, an error, a silent prime or no deck', () => {
    expect(isStillDownloading(deck(), 'other-song')).toBe(false);
    expect(isStillDownloading(deck({ networkState: 1 }))).toBe(false);
    expect(isStillDownloading(deck({ networkState: 3 }))).toBe(false);
    expect(isStillDownloading(deck({ error: { code: 2 } }))).toBe(false);
    expect(isStillDownloading(deck({ src: 'data:audio/mp3;base64,AAAA' }))).toBe(false);
    expect(isStillDownloading(deck({ src: '' }))).toBe(false);
    expect(isStillDownloading(null)).toBe(false);
  });
});

describe('BufferGrowth (#422)', () => {
  it('reports growth per source and remembers when it last grew', () => {
    const g = new BufferGrowth();
    const d = deck({ ends: [] }) as unknown as { buffered: { length: number; end: (i: number) => number }; src: string };
    const el = d as unknown as HTMLMediaElement;
    expect(g.update(el, 0)).toBe(false); // nothing yet
    d.buffered = { length: 1, end: () => 1.2 };
    expect(bufferedEnd(el)).toBe(1.2);
    expect(g.update(el, 2000)).toBe(true);
    expect(g.update(el, 4000)).toBe(false); // no new data
    expect(g.grewRecently(el, 4000)).toBe(true);
    expect(g.grewRecently(el, 2000 + 15_000)).toBe(false);
    d.src = 'https://aidj.example/api/navidrome/stream/next-song';
    expect(g.grewRecently(el, 4000)).toBe(false); // another song: no history
  });
});
