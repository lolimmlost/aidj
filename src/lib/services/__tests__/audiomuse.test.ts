import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAudioFeatures, getSonicArtists, getSonicNeighbours, isAudioMuseConfigured, refreshAudioMuse, resetAudioMuseSession, sonicMatchScore, toMusicalKey } from '../audiomuse';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const loginOk = () => new Response(null, { status: 302, headers: { 'set-cookie': 'session=abc; HttpOnly; Path=/', location: '/' } });

describe('AudioMuse client', () => {
  beforeEach(() => {
    resetAudioMuseSession();
    process.env.AUDIOMUSE_URL = 'http://am.test:30431/';
    process.env.AUDIOMUSE_USERNAME = 'juan';
    process.env.AUDIOMUSE_PASSWORD = 'pw';
  });
  afterEach(() => {
    delete process.env.AUDIOMUSE_URL;
    delete process.env.AUDIOMUSE_USERNAME;
    delete process.env.AUDIOMUSE_PASSWORD;
  });

  it('is off without AUDIOMUSE_URL', async () => {
    delete process.env.AUDIOMUSE_URL;
    expect(isAudioMuseConfigured()).toBe(false);
    const f = vi.fn();
    expect(await getSonicNeighbours({ title: 'x', artist: 'y' }, 5, f as unknown as typeof fetch)).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });

  it('aligns, waits for that, and starts an analysis of all albums once nothing else runs', async () => {
    const states = ['PROGRESS', 'SUCCESS'], starts = [409, 409, 202], asked: string[] = [];
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth')) return loginOk();
      asked.push(new URL(url).pathname);
      if (url.endsWith('/align')) return json({ task_id: 't1' }, 202);
      if (url.includes('/status/')) return json({ state: states.shift() });
      expect(JSON.parse(String(init?.body))).toEqual({ num_recent_albums: 0 });
      return json({}, starts.shift());
    });
    expect(await refreshAudioMuse(0, f as unknown as typeof fetch)).toBe('started');
    expect(asked).toEqual(['/api/servers/align', '/api/status/t1', '/api/status/t1', ...Array(3).fill('/api/analysis/start')]);
  });

  it('starts the analysis on a version without align, and gives up on an error', async () => {
    let start = 202;
    const f = vi.fn(async (url: string) => (url.endsWith('/auth') ? loginOk() : url.endsWith('/align') ? json({}, 404) : json({}, start)));
    expect(await refreshAudioMuse(0, f as unknown as typeof fetch)).toBe('started');
    start = 500;
    await expect(refreshAudioMuse(0, f as unknown as typeof fetch)).rejects.toThrow('HTTP 500');
    delete process.env.AUDIOMUSE_URL;
    expect(await refreshAudioMuse(0, f as unknown as typeof fetch)).toBe('off');
  });

  it('logs in once, sends the cookie, and maps neighbours by Navidrome id (minus the seed)', async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth')) {
        expect(String(init?.body)).toBe('user=juan&password=pw');
        return loginOk();
      }
      expect((init?.headers as Record<string, string>).Cookie).toBe('session=abc');
      expect(url).toContain('item_id=seed1');
      return json([
        { item_id: 'seed1', title: 'Stone Cold Eyes', author: 'it’s murph', distance: 0 },
        { item_id: 'a1', title: 'alone with you', author: 'LONOWN', distance: 0.026 },
        { item_id: 'b2', title: 'As The Rush Comes', author: 'Motorcycle', distance: 0.034 },
      ]);
    });
    const r = await getSonicNeighbours({ id: 'seed1', title: 'Stone Cold Eyes', artist: 'it’s murph' }, 5, f as unknown as typeof fetch);
    expect(r).toEqual([
      { itemId: 'a1', title: 'alone with you', artist: 'LONOWN', distance: 0.026 },
      { itemId: 'b2', title: 'As The Rush Comes', artist: 'Motorcycle', distance: 0.034 },
    ]);
    await getSonicNeighbours({ id: 'seed1', title: 'Stone Cold Eyes', artist: 'it’s murph' }, 5, f as unknown as typeof fetch);
    expect(f.mock.calls.filter(([u]) => String(u).endsWith('/auth'))).toHaveLength(1);
  });

  it('logs in again when the session has expired (redirect to /login)', async () => {
    let calls = 0;
    const f = vi.fn(async (url: string) => {
      if (url.endsWith('/auth')) return loginOk();
      calls++;
      return calls === 1 ? new Response(null, { status: 302, headers: { location: '/login' } }) : json([{ artist: 'Tchami' }, { artist: 'it’s murph' }]);
    });
    expect(await getSonicArtists('it’s murph', 5, f as unknown as typeof fetch)).toEqual([{ name: 'Tchami' }]);
    expect(f.mock.calls.filter(([u]) => String(u).endsWith('/auth'))).toHaveLength(2);
  });

  it('an id AudioMuse never analysed falls back to title + artist', async () => {
    const f = vi.fn(async (url: string) => {
      if (url.endsWith('/auth')) return loginOk();
      return url.includes('item_id=') ? json([]) : json([{ item_id: 'c3', title: 'You’ve Got Me', author: 'Clarcq', distance: 0.042 }]);
    });
    const r = await getSonicNeighbours({ id: 'new1', title: 'Stone Cold Eyes', artist: 'it’s murph' }, 5, f as unknown as typeof fetch);
    expect(r.map((t) => t.artist)).toEqual(['Clarcq']);
  });

  it('404 is its answer for a song it does not know: no error, and the name is tried', async () => {
    const f = vi.fn(async (url: string) => (url.endsWith('/auth') ? loginOk() : url.includes('item_id=') ? new Response('{}', { status: 404 }) : json([{ item_id: 'c3', title: 'T', author: 'A', distance: 0.04 }])));
    expect(await getSonicNeighbours({ id: 'new1', title: 'new one', artist: 'X' }, 5, f as unknown as typeof fetch)).toHaveLength(1);
    const none = vi.fn(async (url: string) => (url.endsWith('/auth') ? loginOk() : new Response('{}', { status: 404 })));
    expect(await getSonicNeighbours({ id: 'new1', title: 'new one', artist: 'X' }, 5, none as unknown as typeof fetch)).toEqual([]);
  });

  it('distance maps to a Last.fm-like match score', () => {
    expect(sonicMatchScore(0.01)).toBe(1);
    expect(sonicMatchScore(0.05)).toBeCloseTo(0.65);
    expect(sonicMatchScore(0.2)).toBeCloseTo(0.3);
  });

  it('audio features: tempo, key as "Dm", energy, in one call per 50 ids', async () => {
    const calls: string[] = [];
    const f = vi.fn(async (url: string) => {
      if (url.endsWith('/auth')) return loginOk();
      calls.push(url);
      const ids = new URL(url).searchParams.get('ids')!.split(',');
      return json({ tracks: ids.map((id) => ({ id, tempo: 125.0, key: id === 'a' ? 'D' : 'F#', scale: id === 'a' ? 'minor' : 'major', energy: 0.84 })) });
    });
    const ids = ['a', 'b', ...Array.from({ length: 60 }, (_, i) => `x${i}`), 'a'];
    const m = await getAudioFeatures(ids, f as unknown as typeof fetch);
    expect(calls).toHaveLength(2); // 62 unique ids
    expect(m.get('a')).toEqual({ bpm: 125, key: 'Dm', energy: 0.84 });
    expect(m.get('b')?.key).toBe('F#');
    expect(calls[0]).toContain('include_embeddings=false');
  });

  it('maps AudioMuse key + scale to the Camelot table format', () => {
    expect(toMusicalKey('C#', 'minor')).toBe('C#m');
    expect(toMusicalKey('Bb', 'major')).toBe('Bb');
    expect(toMusicalKey('', 'minor')).toBeUndefined();
    expect(toMusicalKey(null, 'minor')).toBeUndefined();
  });
});

