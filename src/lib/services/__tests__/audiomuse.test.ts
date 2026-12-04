import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSonicArtists, getSonicNeighbours, isAudioMuseConfigured, resetAudioMuseSession, sonicMatchScore } from '../audiomuse';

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

  it('distance maps to a Last.fm-like match score', () => {
    expect(sonicMatchScore(0.01)).toBe(1);
    expect(sonicMatchScore(0.05)).toBeCloseTo(0.65);
    expect(sonicMatchScore(0.2)).toBeCloseTo(0.3);
  });
});
