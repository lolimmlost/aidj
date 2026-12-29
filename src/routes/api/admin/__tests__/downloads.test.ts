import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getSession: vi.fn(), on: vi.fn(), list: vi.fn(), save: vi.fn(), undo: vi.fn(), change: vi.fn(), remove: vi.fn(), deleted: vi.fn(), back: vi.fn() }));
vi.mock('~/lib/auth/auth', () => ({ auth: { api: { getSession: m.getSession } } }));
vi.mock('~/lib/services/picard', () => ({
  PicardError: class extends Error { constructor(message: string, readonly status = 502) { super(message); } },
  picardIsSetUp: m.on, newDownloads: m.list, saveDownload: m.save, undoDownload: m.undo, changeSong: m.change, deleteSong: m.remove, deletedSongs: m.deleted, putBack: m.back,
}));

import { PicardError } from '~/lib/services/picard';
import { GET, POST } from '../downloads';

const url = 'http://x/api/admin/downloads', id = 'a'.repeat(32);
const get = () => GET({ request: new Request(url) });
const post = (body: unknown, type = 'application/json') => POST({ request: new Request(url, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) }) });
const good = { do: 'save', path: '_metube/a.mp3', title: 'a', pick: { title: 'T', artist: 'A' } };
beforeEach(() => { vi.resetAllMocks(); m.getSession.mockResolvedValue({ user: { role: 'admin' } }); m.on.mockReturnValue(true); m.save.mockResolvedValue({ id, path: 'A/T.mp3' }); });

it('is for admins only', async () => {
  for (const [session, status] of [[null, 401], [{ user: { role: 'user' } }, 403]] as const) {
    m.getSession.mockResolvedValue(session);
    expect([(await get()).status, (await post(good)).status]).toEqual([status, status]);
  }
  expect(m.list).not.toHaveBeenCalled();
  expect(m.save).not.toHaveBeenCalled();
});

it('is off without Picard', async () => {
  m.on.mockReturnValue(false);
  expect((await (await get()).json()).data).toEqual({ on: false, songs: [] });
});

it('saves, undoes, and passes the reason on', async () => {
  expect((await (await post(good)).json()).data).toEqual({ id, path: 'A/T.mp3' });
  expect(m.save).toHaveBeenCalledWith('_metube/a.mp3', 'a', good.pick);
  m.undo.mockResolvedValue({ path: '_metube/a.mp3' });
  expect((await post({ do: 'undo', id, path: 'A/T.mp3', artist: 'A', title: 'T' })).status).toBe(200);
  expect(m.save).toHaveBeenCalledTimes(1);
  m.save.mockRejectedValue(new PicardError('There is a file already', 409));
  const res = await post(good);
  expect([res.status, (await res.json()).message]).toEqual([409, 'There is a file already']);
});

it('changes, deletes and restores', async () => {
  for (const f of [m.change, m.remove, m.back, m.deleted]) f.mockResolvedValue([]);
  await post({ do: 'change', songId: 's', pick: good.pick });
  expect(m.change).toHaveBeenCalledWith('s', good.pick, expect.objectContaining({ move: false, lidarr: false }));
  await post({ do: 'delete', songId: 's', lidarr: true });
  await post({ do: 'delete', path: '_metube/a.mp3', title: 'a' });
  expect(m.remove.mock.calls.map(([w, l]) => [w.songId ?? w.path, l])).toEqual([['s', true], ['_metube/a.mp3', false]]);
  await post({ do: 'restore', id });
  expect(m.back).toHaveBeenCalledWith(id);
  await GET({ request: new Request(`${url}?deleted=1`) });
  expect(m.deleted).toHaveBeenCalled();
  for (const bad of [{ do: 'delete' }, { do: 'delete', songId: '' }, { do: 'restore', id: '../x' }, { songId: 's' }]) expect((await post(bad)).status).toBe(400);
});

it('refuses half a song and a form of another site', async () => {
  expect((await post({ ...good, pick: { title: 'T' } })).status).toBe(400);
  expect((await post(good, 'text/plain')).status).toBe(415);
  expect(m.save).not.toHaveBeenCalled();
});
