/**
 * POST /api/listening-history/record: when a play was heard, and that one play counts once however
 * often it is sent. Runs the real service and drizzle's real SQL; only Postgres is stood in for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Row = Record<string, unknown>;
/** A table with its primary key: enough of Postgres for the one insert this route makes. */
const table = vi.hoisted(() => ({
  rows: [] as Row[],
  sql: [] as string[],
  run(query: string, params: unknown[]): unknown[][] {
    const insert = /^insert into "listening_history" \((.+?)\) values \((.+?)\)(.*)$/.exec(query);
    if (!insert) return [];
    this.sql.push(query);
    const values = insert[2].split(', ').map((v) => (v === 'default' ? undefined : params[Number(v.slice(1)) - 1]));
    const row = Object.fromEntries(insert[1].split(', ').map((c, i) => [c.replaceAll('"', ''), values[i]]));
    if (this.rows.some((r) => r.id === row.id)) {
      if (insert[3].startsWith(' on conflict ("id") do nothing')) return [];
      throw new Error('duplicate key value violates unique constraint "listening_history_pkey"');
    }
    this.rows.push(row);
    return insert[3].includes('returning "id"') ? [[row.id]] : [];
  },
}));
vi.mock('@/lib/db', async () => {
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe: (query: string, params: unknown[]) => {
      const answer = (async () => table.run(query, params))();
      return Object.assign(answer, { values: () => answer });
    },
  };
  return { db: drizzle({ client: client as never, casing: 'snake_case' }) };
});

const getSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth', () => ({ auth: { api: { getSession } } }));
vi.mock('@/lib/config/config', () => ({ getConfigAsync: async () => ({}), getConfig: () => ({}) }));
vi.mock('@/lib/services/lastfm', () => ({ getLastFmClient: () => null }));
const scrobbleSong = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/navidrome', () => ({ scrobbleSong }));
const ensureNavidromeUser = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/navidrome-users', () => ({ ensureNavidromeUser }));

import { Route } from '../record';
import { playStart, MAX_PLAY_AGE_DAYS } from '@/lib/services/listening-history';

const POST = (Route as unknown as { options: { server: { handlers: { POST: (c: { request: Request }) => Promise<Response> } } } }).options.server.handlers.POST;
const post = async (body: unknown) => {
  const res = await POST({ request: new Request('https://aidj.test/api/listening-history/record', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() };
};

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const creds = { username: 'ann_aidj', token: 't', salt: 's' };
const signIn = (id: string) => getSession.mockResolvedValue({ user: { id, name: id, email: `${id}@example.com` } });
/** As the web player sends it. */
const play = { songId: 'song1', artist: 'Radiohead', title: 'Karma Police', album: 'OK Computer', genre: 'Rock', duration: 263.4, playDuration: 250.9, source: 'manual' };

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  table.rows.length = 0;
  table.sql.length = 0;
  signIn('ann');
  scrobbleSong.mockResolvedValue(true);
  ensureNavidromeUser.mockResolvedValue(creds);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('callers that send no time', () => {
  it('are recorded as heard now, with the same answer as before', async () => {
    expect(await post(play)).toEqual({ status: 200, body: { success: true, message: 'Song play recorded' } });
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0]).toMatchObject({
      user_id: 'ann', song_id: 'song1', artist: 'Radiohead', title: 'Karma Police', album: 'OK Computer', genre: 'Rock',
      played_at: '2026-12-22T10:00:00.000Z', play_duration: 250, song_duration: 263, completed: 1, skip_detected: 0, source: 'manual',
    });
    expect(table.rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(table.sql[0]).not.toContain('on conflict');
    expect(scrobbleSong).not.toHaveBeenCalled();
  });

  it('can record the same song twice', async () => {
    await post(play);
    await post(play);
    expect(table.rows).toHaveLength(2);
  });

  it('still mark a skip', async () => {
    await post({ ...play, playDuration: 2, userInitiatedSkip: true });
    expect(table.rows[0]).toMatchObject({ skip_detected: 1, completed: 0 });
  });
});

describe('the session check comes first', () => {
  it.each([['a good play', play], ['a play with a time', { ...play, playedAt: NOW - HOUR, scrobble: true }], ['no JSON at all', '<']])(
    'refuses %s without one', async (_name, body) => {
      getSession.mockResolvedValue(null);
      expect((await post(body)).status).toBe(401);
      expect(table.rows).toHaveLength(0);
      expect(scrobbleSong).not.toHaveBeenCalled();
    });

  it('files the play under the session, whoever the body says', async () => {
    await post({ ...play, playedAt: NOW - HOUR, userId: 'ben', user: { id: 'ben' } });
    expect(table.rows[0].user_id).toBe('ann');
  });
});

describe('when it was heard', () => {
  it.each([
    ['an hour ago', NOW - HOUR, '2026-12-22T09:00:00.000Z'],
    ['to the millisecond', NOW - 12_345, '2026-12-22T09:59:47.655Z'],
    ['just now', NOW, '2026-12-22T10:00:00.000Z'],
    ['ten months ago, on a phone someone else used since', NOW - 300 * DAY, '2026-02-25T10:00:00.000Z'],
    ['exactly at the limit', NOW - MAX_PLAY_AGE_DAYS * DAY, '2025-12-22T10:00:00.000Z'],
  ])('keeps %s', async (_name, playedAt, stored) => {
    expect((await post({ ...play, playedAt })).status).toBe(200);
    expect(table.rows[0].played_at).toBe(stored);
  });

  it.each([
    ['a phone clock that is ahead', NOW + 1],
    ['a year ahead', NOW + 365 * DAY],
    ['a time past the limit', NOW - MAX_PLAY_AGE_DAYS * DAY - 1],
    ['a clock that was never set', 0],
    ['seconds instead of milliseconds', NOW / 1000],
    ['before 1970', -1],
    ['no date at all', 1e300],
  ])('takes now for %s, and keeps the play', async (_name, playedAt) => {
    expect((await post({ ...play, playedAt })).status).toBe(200);
    expect((await post({ ...play, playedAt })).status).toBe(200);
    expect(table.rows.map((r) => r.played_at)).toEqual(['2026-12-22T10:00:00.000Z']);
  });

  it.each([['text', '2026-12-22'], ['null', null], ['an object', {}], ['true', true], ['a list', [NOW]]])(
    'ignores a time that is %s', async (_name, playedAt) => {
      expect((await post({ ...play, playedAt })).status).toBe(200);
      expect(table.rows[0].played_at).toBe('2026-12-22T10:00:00.000Z');
    });

  it('never stores a time that is not in the last year', () => {
    for (const t of [-Infinity, Infinity, NaN, NOW + 1, NOW - 366 * DAY]) expect(playStart(t, NOW).getTime()).toBe(NOW);
    for (const t of [NOW, NOW - 1, NOW - 364 * DAY]) expect(playStart(t, NOW).getTime()).toBe(t);
  });
});

describe('the same play sent twice', () => {
  const kept = { ...play, playedAt: NOW - HOUR, scrobble: true };

  it('is stored and counted in Navidrome once, and the phone hears that it is saved', async () => {
    const saved = { status: 200, body: { success: true, message: 'Song play recorded', scrobbled: true } };
    expect(await post(kept)).toEqual(saved);
    vi.setSystemTime(NOW + 5 * HOUR); // the first answer never got there
    expect(await post(kept)).toEqual(saved);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0].played_at).toBe('2026-12-22T09:00:00.000Z');
    expect(scrobbleSong).toHaveBeenCalledTimes(1);
    expect(scrobbleSong).toHaveBeenCalledWith('song1', true, new Date(NOW - HOUR), creds);
  });

  it('also when both arrive at once', async () => {
    const all = await Promise.all([post(kept), post(kept), post(kept)]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(table.rows).toHaveLength(1);
    expect(scrobbleSong).toHaveBeenCalledTimes(1);
  });

  it('also when its time could not be right', async () => {
    const ahead = { ...kept, playedAt: NOW + HOUR };
    await post(ahead);
    vi.setSystemTime(NOW + 60_000);
    await post(ahead);
    expect(table.rows).toHaveLength(1);
  });

  it('is another play when it started at another time, is another song, or is somebody else\'s', async () => {
    await post(kept);
    await post({ ...kept, playedAt: kept.playedAt + 1 });
    await post({ ...kept, songId: 'song2' });
    signIn('ben');
    await post(kept);
    expect(table.rows).toHaveLength(4);
    expect(scrobbleSong).toHaveBeenCalledTimes(4);
  });
});

describe('counting it in Navidrome', () => {
  const kept = { ...play, playedAt: NOW - HOUR };

  it('happens only when asked', async () => {
    expect((await post(kept)).body).toEqual({ success: true, message: 'Song play recorded' });
    await post({ ...kept, playedAt: NOW - 2 * HOUR, scrobble: false });
    expect(scrobbleSong).not.toHaveBeenCalled();
    expect(table.rows).toHaveLength(2);
  });

  it('says so when Navidrome is down or the account is unavailable, and keeps the play', async () => {
    scrobbleSong.mockResolvedValueOnce(false);
    expect((await post({ ...kept, scrobble: true })).body).toMatchObject({ success: true, scrobbled: false });
    ensureNavidromeUser.mockRejectedValueOnce(new Error('no account'));
    expect((await post({ ...kept, songId: 'song2', scrobble: true })).body).toMatchObject({ success: true, scrobbled: false });
    expect(table.rows).toHaveLength(2);
  });

  it('sends Navidrome the corrected time too', async () => {
    await post({ ...kept, playedAt: 0, scrobble: true });
    expect(scrobbleSong).toHaveBeenCalledWith('song1', true, new Date(NOW), creds);
  });
});
