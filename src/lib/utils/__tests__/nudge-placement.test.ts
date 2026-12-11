import { describe, expect, it } from 'vitest';
import { placeNudgePicks } from '../nudge-placement';

const seeded = (seed = 3) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const queue = (n: number) => Array.from({ length: n }, (_, i) => `q${i}`);

describe('placeNudgePicks', () => {
  it('first pick lands in the next 1–3 songs; the rest stay inside the spread window', () => {
    for (let s = 1; s < 60; s++) {
      const out = placeNudgePicks(queue(328), 3, ['p0', 'p1', 'p2', 'p3', 'p4'], 10, seeded(s));
      expect(out).toHaveLength(333);
      expect(out.slice(0, 4)).toEqual(['q0', 'q1', 'q2', 'q3']); // played + current untouched
      expect(out.indexOf('p0')).toBeGreaterThanOrEqual(4);
      expect(out.indexOf('p0')).toBeLessThanOrEqual(6);
      for (const p of ['p1', 'p2', 'p3', 'p4']) expect(out.indexOf(p)).toBeLessThanOrEqual(4 + 10 + 4);
    }
  });

  it('keeps the rest of the queue in order', () => {
    const out = placeNudgePicks(queue(50), 0, ['a', 'b', 'c'], 5, seeded());
    expect(out.filter((x) => x.startsWith('q'))).toEqual(queue(50));
  });

  it('appends when nothing is queued after the current song', () => {
    const out = placeNudgePicks(['now'], 0, ['a', 'b'], 10, seeded());
    expect(out[0]).toBe('now');
    expect([...out.slice(1)].sort()).toEqual(['a', 'b']);
  });

  it('a short queue is fine with a big spread', () => {
    const out = placeNudgePicks(queue(3), 0, ['a', 'b', 'c'], 30, seeded());
    expect(out).toHaveLength(6);
    expect(out[0]).toBe('q0');
  });
});
