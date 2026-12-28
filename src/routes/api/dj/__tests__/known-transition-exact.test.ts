import { describe, expect, it, vi } from 'vitest';

vi.mock('~/lib/auth/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('~/lib/db', () => ({ db: {} }));
import { exactMix } from '../known-transitions/$id';

const mix = { kind: 'swap', entryA: 36, cueB: 0, N: 8, S: 8, kill: 0.5, bass: 'swap', depth: 'full', endA: 45, deB: 8, hold: 0 };

describe('the whole mix kept with a pick', () => {
  it('keeps what belongs to it, and nothing else', () => {
    expect(exactMix({ ...mix, extra: 'x'.repeat(1000) })).toEqual(mix);
    expect(exactMix({ ...mix, depth: 'odd' })?.depth).toBeNull();
  });
  it('is left out when it is not a mix', () => {
    for (const v of [undefined, null, 'swap', {}, { ...mix, N: '8' }, { ...mix, bass: 'loud' }, { ...mix, entryA: 1e9 }]) expect(exactMix(v)).toBeUndefined();
  });
});
