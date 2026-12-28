import { beforeEach, describe, expect, it, vi } from 'vitest';

let safeMode: boolean | 'unreadable' = false;
vi.mock('../../../lib/db', () => {
  const rows = (table: unknown) => (table === 'preferences' ? [{ playbackSettings: { safeMode } }]
    : [{ artist: 'a', title: 'clean', isExplicit: false }, { artist: 'a', title: 'rude', isExplicit: true }]);
  const select = () => {
    let table: unknown;
    const q = {
      from: (t: { name: string }) => { table = t.name; return q; },
      where: () => q,
      limit: () => { if (safeMode === 'unreadable') throw new Error('no database'); return Promise.resolve(rows(table)); },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(rows(table)).then(ok),
    };
    return q;
  };
  return { db: { select, insert: () => ({ values: () => ({ onConflictDoUpdate: () => Promise.resolve(), onConflictDoNothing: () => Promise.resolve() }) }) } };
});
vi.mock('../../../lib/db/schema', () => ({
  userPreferences: { name: 'preferences', userId: 'userId', playbackSettings: 'playbackSettings' },
  explicitContentCache: { name: 'explicit', artist: 'artist', title: 'title', isExplicit: 'isExplicit' },
}));
vi.mock('drizzle-orm', () => ({ and: vi.fn(), eq: vi.fn(), inArray: vi.fn() }));

import { withoutExplicitInSafeMode } from '@/lib/services/explicit-content';

const songs = [{ id: '1', name: 'clean', artist: 'A' }, { id: '2', name: 'rude', artist: 'A' }] as never[];
const ids = async () => (await withoutExplicitInSafeMode('u1', songs) as { id: string }[]).map((s) => s.id);

/** Start radio (api/radio/seeded) was the one list Safe mode didn't touch, though Settings says it does. */
describe('Safe mode for Start radio', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) }))); });

  it('leaves out explicit songs when it is on', async () => { safeMode = true; expect(await ids()).toEqual(['1']); });
  it('changes nothing when it is off', async () => { safeMode = false; expect(await ids()).toEqual(['1', '2']); });
  it("plays on when it can't be checked", async () => { safeMode = 'unreadable'; expect(await ids()).toEqual(['1', '2']); });
});
