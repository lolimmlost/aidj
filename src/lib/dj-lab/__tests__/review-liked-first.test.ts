import { describe, expect, it } from 'vitest';
import { stepsOf } from '@/components/dj-lab/SetReview';
import type { SavedSet } from '../sets';
import { liveThumbs, type LabVote } from '../votes';

const flag = (a: string, b: string, thumb: 'up' | 'down', at: string): LabVote => ({
  id: `${a}${b}${at}`, at, kind: 'flag', a: { id: a, title: a, artist: 'x' }, b: { id: b, title: b, artist: 'x' }, setBpm: 128, thumb, tags: [], note: '',
});

const set: SavedSet = {
  id: 's1', startedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T01:00:00Z', setBpm: 128, mode: 'dropchain',
  tracks: ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, title: id, artist: 'x', at: i * 180, ...(i ? { kind: 'chain', bars: 16 } : {}) })),
};

describe('set review: transitions you liked live come first', () => {
  it('puts 👍 transitions first, each group in play order', () => {
    const thumbs = liveThumbs([flag('c', 'd', 'up', '2026-12-01T00:40:00Z'), flag('a', 'b', 'up', '2026-12-01T00:05:00Z'), flag('b', 'c', 'down', '2026-12-01T00:20:00Z')]);
    const order = stepsOf(set, thumbs).map((s) => `${s.fromId}>${s.toId}${s.liked ? ' 👍' : ''}`);
    expect(order).toEqual(['a>b 👍', 'c>d 👍', 'b>c', 'd>e']);
  });

  it('the newest thumb on a pair wins', () => {
    const thumbs = liveThumbs([flag('a', 'b', 'down', '2026-12-02T00:00:00Z'), flag('a', 'b', 'up', '2026-12-01T00:00:00Z')]);
    expect(thumbs.get('a>b')).toBe('down');
    expect(stepsOf(set, thumbs)[0].liked).toBe(false);
  });

  it('counts thumbs kept with the set, given on another device', () => {
    const fromPhone: SavedSet = { ...set, tracks: set.tracks.map((t) => (t.id === 'e' ? { ...t, thumb: 'up' } : t.id === 'b' ? { ...t, thumb: 'up' } : t)) };
    expect(stepsOf(fromPhone).map((s) => s.toId)).toEqual(['b', 'e', 'c', 'd']);
    // a newer word in this browser wins
    expect(stepsOf(fromPhone, liveThumbs([flag('a', 'b', 'down', '2026-12-02T00:00:00Z')])).map((s) => s.toId)).toEqual(['e', 'b', 'c', 'd']);
  });

  it('keeps play order when nothing was liked', () => {
    expect(stepsOf(set).map((s) => s.fromId)).toEqual(['a', 'b', 'c', 'd']);
  });
});
