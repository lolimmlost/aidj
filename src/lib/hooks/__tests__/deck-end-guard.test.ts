import { describe, expect, it } from 'vitest';
import { AutoAdvanceBreaker, positionFitsSong } from '../deck-end-guard';

describe('positionFitsSong', () => {
  it('accepts positions within the song and a normal end crossing', () => {
    expect(positionFitsSong(0, 187.6)).toBe(true);
    expect(positionFitsSong(120, 187.6)).toBe(true);
    expect(positionFitsSong(187.9, 187.6)).toBe(true);
    expect(positionFitsSong(192, 187.6)).toBe(true);
  });

  it("rejects a position left over from a longer stream (the 2026-11-29 cascade)", () => {
    // deck paused at 662.8 s in a long track; the next songs were 187.6 s, 194.4 s, …
    for (const d of [187.6, 194.4, 146.6, 368]) expect(positionFitsSong(662.8, d)).toBe(false);
  });

  it('rejects an unknown length', () => {
    expect(positionFitsSong(10, 0)).toBe(false);
  });
});

describe('AutoAdvanceBreaker', () => {
  it('allows 3 advances in 10 s, then refuses until the window passes', () => {
    const b = new AutoAdvanceBreaker();
    expect([b.allow(0), b.allow(100), b.allow(200)]).toEqual([true, true, true]);
    expect(b.allow(300)).toBe(false);
    expect(b.allow(9_000)).toBe(false);
    expect(b.allow(10_001)).toBe(true);
  });

  it('never trips on songs ending minutes apart', () => {
    const b = new AutoAdvanceBreaker();
    for (let i = 0; i < 20; i++) expect(b.allow(i * 180_000)).toBe(true);
  });
});
