import { describe, expect, it } from 'vitest';
import { fullOrder, moveWithin } from '../order';

describe('playlist order', () => {
  it('saved first, new ones after, gone ones dropped', () => {
    expect(fullOrder(['a', 'b', 'c', 'd'], ['c', 'x', 'a'])).toEqual(['c', 'a', 'b', 'd']);
  });

  it('moves within the shown slice and keeps hidden ones in place', () => {
    const order = ['a', 'P', 'b', 'c', 'Q', 'd'];
    // P and Q are pinned (hidden from the list)
    expect(moveWithin(order, ['a', 'b', 'c', 'd'], 'd', 'a')).toEqual(['d', 'P', 'a', 'b', 'Q', 'c']);
    expect(moveWithin(order, ['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['b', 'P', 'c', 'a', 'Q', 'd']);
  });

  it('ignores a drop on itself or an unknown id', () => {
    const order = ['a', 'b'];
    expect(moveWithin(order, order, 'a', 'a')).toBe(order);
    expect(moveWithin(order, order, 'a', 'z')).toBe(order);
  });
});
