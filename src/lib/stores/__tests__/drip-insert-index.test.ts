import { describe, it, expect } from 'vitest';
import { dripInsertIndex } from '@/lib/stores/audio';

const list = (...ids: string[]) => ids.map((id) => ({ id }));

describe('dripInsertIndex', () => {
  it('goes right after the current song when nothing is queued by you', () => {
    expect(dripInsertIndex(list('a', 'b', 'c'), 0, {})).toBe(1);
  });

  it('goes behind songs you chose to play next', () => {
    expect(dripInsertIndex(list('a', 'x', 'y', 'c'), 0, { x: 'next', y: 'now' })).toBe(3);
  });

  it('does not skip songs you added at the end, or a later Play next song', () => {
    expect(dripInsertIndex(list('a', 'e', 'x'), 0, { e: 'end', x: 'next' })).toBe(1);
  });

  it('goes at the end when every remaining song is yours', () => {
    expect(dripInsertIndex(list('a', 'b', 'x'), 1, { x: 'next' })).toBe(3);
  });
});
