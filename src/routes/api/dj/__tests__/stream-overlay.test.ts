import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const getSession = vi.fn();
vi.mock('~/lib/auth/auth', () => ({ auth: { api: { getSession: (...a: unknown[]) => getSession(...a) } } }));

import { __resetOverlayForTests, overlayFor, STALE_MS } from '~/lib/services/stream-overlay';
import { GET, POST } from '../stream-overlay';

const URL_ = 'http://x/api/dj/stream-overlay';
const get = (q = '') => GET({ request: new Request(URL_ + q) });
const post = (body: unknown, q = '') => POST({ request: new Request(URL_ + q, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }) });
const keyOf = async (r: Response) => ((await r.json()) as { data: { key: string } }).data.key;
const shown = async (key: string) => ((await (await get(`?key=${key}&data=1`)).json()) as { data: unknown }).data;
const song = { now: { title: 'One', artist: 'A' }, next: { title: 'Two', artist: 'B' }, bpm: 126.4 };

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'overlay-'));
  process.env.STREAM_OVERLAY_FILE = join(dir, 'keys.json');
});
afterAll(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  await rm(join(dir, 'keys.json'), { force: true });
  __resetOverlayForTests();
  getSession.mockReset();
  getSession.mockResolvedValue({ user: { id: 'me', role: 'admin' } });
});

describe('the now-playing overlay', () => {
  it('shows the song to whoever has the address, without signing in', async () => {
    const key = await keyOf(await get());
    expect((await post(song)).status).toBe(204);
    getSession.mockResolvedValue(null);
    const page = await get(`?key=${key}`);
    expect(page.headers.get('Content-Type')).toContain('text/html');
    expect(await shown(key)).toEqual({ ...song, bpm: 126 });
  });

  it('shows nothing without the right key', async () => {
    await get();
    await post(song);
    for (const q of ['?key=', '?key=wrong&data=1', '?key=undefined']) expect((await get(q)).status).toBe(404);
  });

  it('keeps the key over a restart, readable by the app alone', async () => {
    const key = await keyOf(await get());
    __resetOverlayForTests();
    expect(await keyOf(await get())).toBe(key);
    expect((await stat(join(dir, 'keys.json'))).mode & 0o777).toBe(0o600);
  });

  it('a new key ends the old address', async () => {
    const old = await keyOf(await get());
    const now = await keyOf(await post('', '?new=1'));
    expect(now).not.toBe(old);
    expect((await get(`?key=${old}`)).status).toBe(404);
    expect((await get(`?key=${now}`)).status).toBe(200);
  });

  it('never replaces a key file it cannot read', async () => {
    await writeFile(join(dir, 'keys.json'), '{broken');
    await expect(get()).rejects.toThrow();
    expect(await readFile(join(dir, 'keys.json'), 'utf8')).toBe('{broken');
  });

  it('is empty after the set, and when the Lab has gone quiet', async () => {
    const key = await keyOf(await get());
    await post(song);
    expect(await overlayFor(key, Date.now() + STALE_MS + 1)).toBeNull();
    await post({});
    expect(await shown(key)).toBeNull();
  });

  it('is told only by an admin, and only something sensible', async () => {
    expect((await post('not json')).status).toBe(400);
    expect((await post('x'.repeat(5000))).status).toBe(413);
    getSession.mockResolvedValue({ user: { id: 'you', role: 'user' } });
    expect((await post(song)).status).toBe(403);
    expect((await get()).status).toBe(403);
    getSession.mockResolvedValue(null);
    expect((await post(song)).status).toBe(401);
    expect((await get()).status).toBe(401);
  });
});
