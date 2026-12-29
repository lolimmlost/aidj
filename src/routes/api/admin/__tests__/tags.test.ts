import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getSession: vi.fn(), songsToFix: vi.fn(), findMatches: vi.fn(), sessionFor: vi.fn() }));
vi.mock('~/lib/auth/auth', () => ({ auth: { api: { getSession: m.getSession } } }));
vi.mock('~/lib/services/tag-fix', () => ({ songsToFix: m.songsToFix, findMatches: m.findMatches, sessionFor: m.sessionFor }));
vi.mock('~/lib/services/picard', () => ({ picardIsSetUp: () => true }));

import { GET, POST } from '../tags';

const url = 'http://x/api/admin/tags', id = 'a0000000-0000-4000-8000-000000000001';
const get = (q = '') => GET({ request: new Request(url + q) });
const post = (body: unknown, type = 'application/json') => POST({ request: new Request(url, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) }) });
const good = { root: '/m', picks: [{ songId: '1', title: 'T', artist: 'A', recordingId: id, releaseId: id }, { songId: '2', title: 'T', artist: 'A' }] };
beforeEach(() => {
  vi.resetAllMocks();
  m.getSession.mockResolvedValue({ user: { role: 'admin' } });
  m.sessionFor.mockResolvedValue({ file: Buffer.from('zz'), gone: 1 });
});

describe('fix tags route', () => {
  it('is for admins only', async () => {
    for (const [session, status] of [[null, 401], [{ user: { role: 'user' } }, 403]] as const) {
      m.getSession.mockResolvedValue(session);
      expect([(await get()).status, (await post(good)).status]).toEqual([status, status]);
    }
    expect(m.songsToFix).not.toHaveBeenCalled();
    expect(m.sessionFor).not.toHaveBeenCalled();
  });

  it('lists songs, and looks one up', async () => {
    m.songsToFix.mockResolvedValue([]);
    await get('?q=glow');
    expect(m.songsToFix).toHaveBeenCalledWith('glow');
    await get('?title=Glow&artist=Nova%20Kite&duration=274');
    expect(m.findMatches).toHaveBeenCalledWith({ title: 'Glow', artist: 'Nova Kite', duration: 274 });
    m.songsToFix.mockRejectedValue(new Error('secret'));
    const res = await get();
    expect([res.status, await res.text()]).toEqual([502, expect.not.stringContaining('secret')]);
  });

  it('gives the file, and says how many songs are gone', async () => {
    const res = await post(good);
    expect([res.status, res.headers.get('x-songs-gone'), await res.text()]).toEqual([200, '1', 'zz']);
    expect(m.sessionFor).toHaveBeenCalledWith('/m', good.picks);
    m.sessionFor.mockResolvedValue({ file: Buffer.from(''), gone: 2 });
    expect((await post(good)).status).toBe(404);
  });

  it('refuses a pick without a song or an id, no folder, and a form of another site', async () => {
    m.sessionFor.mockClear();
    expect((await post({ ...good, root: ' ' })).status).toBe(400);
    expect((await post({ ...good, picks: [] })).status).toBe(400);
    expect((await post({ ...good, picks: [{ songId: '1', title: 'T', artist: 'A', recordingId: 'x' }] })).status).toBe(400);
    expect((await post({ ...good, picks: [{ songId: '1', title: 'T' }] })).status).toBe(400);
    expect((await post(good, 'text/plain')).status).toBe(415);
    expect(m.sessionFor).not.toHaveBeenCalled();
  });
});
