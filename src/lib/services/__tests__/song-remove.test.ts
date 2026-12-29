import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ rows: [] as unknown[], deleted: vi.fn(), updated: vi.fn(), creds: vi.fn(), unstar: vi.fn(), mirror: vi.fn() }));
vi.mock('@/lib/db', () => {
  const tx = {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: async () => m.rows }) }) }),
    update: () => ({ set: (v: unknown) => ({ where: async () => m.updated(v) }) }),
    delete: () => ({ where: async () => m.deleted() }),
  };
  return { db: { transaction: (f: (t: typeof tx) => unknown) => f(tx) } };
});
vi.mock('../navidrome', () => ({ unstarSong: m.unstar }));
vi.mock('../navidrome-users', () => ({ getNavidromeUserCreds: m.creds }));
vi.mock('../playlist-navidrome-mirror', () => ({ mirrorRemoveSong: m.mirror }));
import { removeSongReferences } from '../song-remove';

beforeEach(() => { vi.resetAllMocks(); m.rows = []; m.creds.mockImplementation(async (id: string) => (id === 'none' ? null : { username: id })); m.unstar.mockResolvedValue(undefined); });

it('takes only this song out of each playlist, with its owner\'s account', async () => {
  m.rows = [{ id: 'p1', userId: 'ana', navidromeId: 'n1' }, { id: 'p1', userId: 'ana', navidromeId: 'n1' }, { id: 'p2', userId: 'bo', navidromeId: null }, { id: 'p3', userId: 'none', navidromeId: 'n3' }];
  await removeSongReferences('s', []);
  expect(m.deleted).toHaveBeenCalledTimes(1);
  expect(m.mirror.mock.calls).toEqual([['n1', 's', { username: 'ana' }]]);
});

it('takes the stars off, and one failing account does not stop the next', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  m.unstar.mockRejectedValueOnce(new Error('x'));
  await removeSongReferences('s', ['ana', 'none', 'bo']);
  expect(m.unstar.mock.calls).toEqual([['s', { username: 'ana' }], ['s', { username: 'bo' }]]);
  expect(m.updated).toHaveBeenCalledWith({ isActive: 0 });
  expect(m.updated).toHaveBeenCalledWith({ songId: null }); // the thumbs keep their artist and title
  expect(m.deleted).not.toHaveBeenCalled(); // it was in no playlist
});
