// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineSnapshot } from '../engine';

const snap = (over: object = {}) =>
  ({ status: 'playing', now: { song: { id: '1', title: 'One', artist: 'A' }, analysis: { bpm: 120 }, rate: 1.05 }, next: { state: 'locked', song: { id: '2', title: 'Two', artist: 'B' } }, ...over }) as unknown as EngineSnapshot;
let calls: { method?: string; body?: string }[];

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  localStorage.clear();
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: { method?: string; body?: string }) => {
    calls.push(init);
    return { ok: true, json: async () => ({ data: { key: 'k1' } }) };
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('telling the server what plays', () => {
  it('says nothing until you ask for the address, then each change once and a sign of life', async () => {
    const { overlayUrl, watchOverlay } = await import('../stream-overlay');
    let now = snap();
    let changed = () => {};
    watchOverlay({ getSnapshot: () => now, subscribe: (f: () => void) => ((changed = f), () => {}) } as never);
    vi.advanceTimersByTime(60_000);
    expect(calls).toHaveLength(0);

    expect(await overlayUrl()).toBe(`${location.origin}/api/dj/stream-overlay?key=k1`);
    const told = () => calls.filter((c) => c.method === 'POST').map((c) => JSON.parse(c.body!));
    expect(told()).toEqual([{ now: { title: 'One', artist: 'A' }, next: { title: 'Two', artist: 'B' }, bpm: 126 }]);
    changed();
    expect(told()).toHaveLength(1);
    vi.advanceTimersByTime(20_000);
    expect(told()).toHaveLength(2);
    now = snap({ status: 'idle', now: undefined, next: undefined });
    changed();
    expect(told().at(-1)).toEqual({});
    vi.advanceTimersByTime(60_000);
    expect(told()).toHaveLength(3);
  });

  it('leaves out a next song that failed to load', async () => {
    const { overlayOf } = await import('../stream-overlay');
    expect(overlayOf(snap({ next: { state: 'failed', song: { title: 'Two', artist: 'B' } } })).next).toBeUndefined();
  });
});
