/**
 * The AI DJ in Safe Mode. Seen in the logs of 2026-12-24: 27 of 50 times the phone asked for one song and got none,
 * since the one picked was explicit and nobody picked another.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let safeMode: boolean | 'unreadable';
/** What the profile has to offer, and the other sources after it. Explicit ones are called "rude…". */
let profile: string[], others: string[];
/** Which songs have been looked up. */
let lookedUp: string[];
const song = (id: string) => ({ id, name: id, title: id, artist: `Artist ${id}`, albumId: '', duration: 200, track: 1, url: '' });

vi.mock('@/lib/db', () => {
  const select = () => {
    let table = '';
    const rows = () => {
      if (table === 'preferences' && safeMode === 'unreadable') throw new Error('no database');
      return table === 'preferences' ? [{ playbackSettings: { safeMode } }] : [];
    };
    const q = {
      from: (t: { name: string }) => { table = t.name; return q; },
      where: () => q,
      limit: async () => rows(),
      then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(rows).then(ok, no),
    };
    return q;
  };
  return { db: { select, insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }) } };
});
vi.mock('@/lib/db/schema', () => ({
  userPreferences: { name: 'preferences' }, explicitContentCache: { name: 'explicit' }, listeningHistory: { name: 'history' },
}));
vi.mock('drizzle-orm', () => ({ and: vi.fn(), eq: vi.fn(), gte: vi.fn(), inArray: vi.fn() }));
vi.mock('@/lib/auth/auth', () => ({ auth: { api: { getSession: async () => ({ user: { id: 'u1' } }) } } }));
vi.mock('@/lib/services/navidrome', () => ({ getSongsByIds: async () => [] }));
vi.mock('@/lib/services/artist-fatigue', () => ({ calculateArtistFatigue: async () => new Map() }));
vi.mock('@/lib/services/profile-recommendations', () => ({
  hasProfileData: async () => true,
  getProfileBasedRecommendations: vi.fn(async (_u: string, _s: unknown, { limit }: { limit: number }) => profile.slice(0, limit).map(song)),
}));
vi.mock('@/lib/services/recommendations', () => ({
  getRecommendations: vi.fn(async ({ limit }: { limit: number }) => ({ songs: others.slice(0, limit).map(song), source: 'blended', mode: 'similar' })),
}));

import { POST } from '../ai-dj/recommendations';

const ask = async (batchSize: number, useProfileBased = false) => {
  const res = await POST({ request: new Request('http://localhost/api/ai-dj/recommendations', { method: 'POST', body: JSON.stringify({ currentSong: song('now'), batchSize, useProfileBased }) }) });
  const { recommendations, source } = await res.json();
  return [recommendations.map((s: { id: string }) => s.id).join(' '), source];
};

beforeEach(() => {
  safeMode = true; lookedUp = []; profile = []; others = [];
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
  // Deezer, which knows them all
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const [, artist, title] = /^Artist (\S+) (\S+)$/.exec(new URL(url).searchParams.get('q')!)!.map(String);
    lookedUp.push(title);
    return Response.json({ data: [{ artist: { name: `Artist ${artist}` }, title, explicit_lyrics: title.startsWith('rude') }] });
  }));
});

describe('the AI DJ in Safe Mode', () => {
  it('one song is wanted and the first is explicit: the next one that is not', async () => {
    profile = ['rude1', 'rude2', 'a', 'b'];
    expect(await ask(1, true)).toEqual(['a', 'profile-based']);
    expect(lookedUp).toEqual(['rude1', 'rude2', 'a']); // no more than it needs: each costs a request
  });

  it('nothing but explicit ones from the profile: from the other sources', async () => {
    profile = ['rude1', 'rude2']; others = ['rude3', 'c'];
    expect(await ask(1, true)).toEqual(['c', 'blended']);
  });

  it('several are wanted: as many as that, the best ones first', async () => {
    others = ['a', 'rude1', 'rude2', 'b', 'rude3', 'c', 'd', 'e', 'f'];
    expect(await ask(3)).toEqual(['a b c', 'blended']);
    expect(lookedUp).not.toContain('d');
  });

  it('there are none at all: an empty answer, not explicit ones', async () => {
    profile = ['rude1']; others = ['rude2', 'rude3'];
    expect(await ask(3, true)).toEqual(['', 'blended']);
  });

  it.each([false, 'unreadable'] as const)('Safe Mode is %s: just what was picked, and nobody is asked', async (off) => {
    safeMode = off; profile = ['rude1', 'a']; others = ['rude2', 'a', 'b', 'c'];
    expect(await ask(1, true)).toEqual(['rude1', 'profile-based']);
    expect(await ask(3)).toEqual(['rude2 a b', 'blended']);
    expect(lookedUp).toEqual([]);
  });

  it('Deezer does not answer: they stay as they are', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('no connection'); }));
    others = ['rude1', 'a', 'b', 'c'];
    expect(await ask(3)).toEqual(['rude1 a b', 'blended']);
  });
});
