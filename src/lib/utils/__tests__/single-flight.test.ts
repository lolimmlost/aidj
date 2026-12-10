import { describe, expect, it, vi } from 'vitest';
import { singleFlight } from '../single-flight';

describe('singleFlight', () => {
  it('runs once for concurrent callers with the same key', async () => {
    const m = new Map<string, Promise<number>>();
    const run = vi.fn(() => new Promise<number>((r) => setTimeout(() => r(7), 10)));
    const out = await Promise.all([1, 2, 3, 4].map(() => singleFlight(m, 'u1', run)));
    expect(out).toEqual([7, 7, 7, 7]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(m.size).toBe(0);
  });

  it('keeps different keys apart and runs again after settling, including after a failure', async () => {
    const m = new Map<string, Promise<string>>();
    const run = vi.fn(async () => 'ok');
    await Promise.all([singleFlight(m, 'a', run), singleFlight(m, 'b', run)]);
    expect(run).toHaveBeenCalledTimes(2);
    const boom = vi.fn(async () => { throw new Error('x'); });
    await expect(singleFlight(m, 'a', boom)).rejects.toThrow('x');
    await singleFlight(m, 'a', run);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
