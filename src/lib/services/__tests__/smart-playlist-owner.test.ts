/**
 * Smart playlists run as their owner in Navidrome: it evaluates loved / play count /
 * rating rules for the playlist's owner, so a user's must not be made with the admin token.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../navidrome', () => ({
  getAuthToken: vi.fn(async () => 'ADMIN'),
  getPlaylist: vi.fn(async () => ({ id: 'tmp', name: 't', entry: [{ id: 's1', title: 'One', artist: 'A', album: '', albumId: 'al', duration: '200', track: '1' }] })),
}));
vi.mock('../../config/config', () => ({ getConfig: () => ({ navidromeUrl: 'http://nd' }) }));

import { getPlaylist } from '../navidrome';
import { previewSmartPlaylistRules } from '../navidrome-smart-playlists';

const owner = { token: 'USER', creds: { username: 'u_aidj', token: 't', salt: 's' } };

describe('smart playlists as their owner', () => {
  let calls: Array<{ url: string; method: string; auth: string | null }>;
  beforeEach(() => {
    calls = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const i = init as RequestInit;
      calls.push({ url: String(url), method: i.method ?? 'GET', auth: new Headers(i.headers).get('x-nd-authorization') });
      return new Response(JSON.stringify({ id: 'tmp', name: 't', songCount: 1 }), { status: 200 });
    });
    vi.mocked(getPlaylist).mockClear();
  });

  it("creates, reads and deletes a user's preview as the user", async () => {
    const songs = await previewSmartPlaylistRules({ all: [{ is: { loved: true } }] }, 10, owner);
    expect(songs.map((s) => s.id)).toEqual(['s1']);
    expect(calls.map((c) => [c.method, c.auth])).toEqual([['POST', 'Bearer USER'], ['DELETE', 'Bearer USER']]);
    expect(getPlaylist).toHaveBeenCalledWith('tmp', owner.creds);
  });

  it('uses the admin account without an owner (AIDJ admins)', async () => {
    await previewSmartPlaylistRules({ all: [{ is: { loved: true } }] }, 10);
    expect(calls.map((c) => c.auth)).toEqual(['Bearer ADMIN', 'Bearer ADMIN']);
    expect(getPlaylist).toHaveBeenCalledWith('tmp', undefined);
  });
});
