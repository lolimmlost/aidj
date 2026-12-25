import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteServerTime, serverIso, serverTime, stampAfter } from '../server-clock';

const NOW = Date.parse('2026-12-22T04:00:00.000Z');
const MIN = 60_000;
const iso = (at: number) => new Date(at).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  noteServerTime(iso(NOW), NOW, NOW);
});
afterEach(() => { vi.useRealTimers(); });

describe("the server's clock", () => {
  it('leaves a clock that is right alone, however slow the answer', () => {
    noteServerTime(iso(NOW + 100), NOW, NOW + 8_000);
    expect(serverTime()).toBe(NOW);
  });

  it.each([-5 * MIN, 5 * MIN])('corrects one that is %i ms behind', (behind) => {
    noteServerTime(iso(NOW + behind + 50), NOW, NOW + 100);
    expect(serverTime()).toBe(NOW + behind);
    expect(serverIso(NOW - MIN)).toBe(iso(NOW + behind - MIN));
  });

  it('stops correcting one that was put right since', () => {
    noteServerTime(iso(NOW + 5 * MIN), NOW, NOW + 100);
    noteServerTime(iso(NOW + 50), NOW, NOW + 100);
    expect(serverTime()).toBe(NOW);
  });

  it('takes no notice of an answer without a time, or one that took too long to tell', () => {
    noteServerTime(undefined, NOW, NOW + 100);
    noteServerTime('soon', NOW, NOW + 100);
    noteServerTime(iso(NOW + 5 * MIN), NOW, NOW + 11_000); // the page slept
    noteServerTime(iso(NOW + 5 * MIN), NOW, NOW - 1); // the clock was changed meanwhile
    expect(serverTime()).toBe(NOW);
  });
});

describe('the stamp of a change', () => {
  it('is now, when what it changes is older or has none', () => {
    expect(stampAfter()).toBe(iso(NOW));
    expect(stampAfter('', null, undefined, iso(NOW - MIN))).toBe(iso(NOW));
  });

  it('is just after what it changes, when that came from a clock that runs ahead', () => {
    expect(stampAfter(iso(NOW - MIN), iso(NOW + 5 * MIN), null)).toBe(iso(NOW + 5 * MIN + 1));
  });
});
