/** The profile's picks: a good one more often than a poor one, and in the order they were chosen, since the first is the one that plays. */
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../db', () => {
  const q: Record<string, unknown> = {};
  for (const f of ['select', 'from', 'where', 'orderBy', 'limit']) q[f] = () => q;
  q.then = (ok: (v: unknown[]) => unknown) => Promise.resolve([]).then(ok);
  return { db: q };
});
vi.mock('../compound-scoring', () => ({
  getCompoundScoredRecommendations: async () => [['good', 5], ['fair', 2], ['poor', 0]].map(([songId, recencyWeightedScore]) => ({ songId, artist: `by ${songId}`, title: songId, recencyWeightedScore })),
}));
vi.mock('../liked-songs-sync', () => ({ getLikedSongIds: async () => new Set() }));
vi.mock('../skip-scoring', () => ({ calculateSkipScores: async () => new Map() }));
// Navidrome sends songs in an order of its own.
vi.mock('../navidrome', () => ({ getSongsByIds: async (ids: string[]) => ['fair', 'gone', 'good', 'poor'].filter((id) => ids.includes(id)).map((id) => ({ id, title: id })) }));

import { getProfileBasedRecommendations } from '../profile-recommendations';

const pick = async (limit: number) => (await getProfileBasedRecommendations('u1', { id: 'now', title: 'now', artist: 'Now' } as never, { limit })).map((s) => s.id);
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });

it('the order is the one they were chosen in, also when all of them are', async () => {
  for (const limit of [3, 8]) {
    vi.spyOn(Math, 'random').mockReturnValue(0); // always the best that is left
    expect(await pick(limit)).toEqual(['good', 'fair', 'poor']);
    vi.spyOn(Math, 'random').mockReturnValue(0.999999); // and always the last
    expect(await pick(limit)).toEqual(['poor', 'fair', 'good']);
  }
});

it('one that has been chosen no longer counts: the next is a good one again', async () => {
  // First the best (0), then the first of the two that are left: up to its share of what is left, not of everything.
  const chance = vi.spyOn(Math, 'random');
  chance.mockReturnValueOnce(0).mockReturnValueOnce(0.5);
  expect(await pick(2)).toEqual(['good', 'fair']);
});
