import { describe, expect, it } from 'vitest';
import { demoBlock, isGuestEmail, normalisePath } from '../demo-mode';

describe('demoBlock', () => {
  it('blocks download, admin, account and LLM APIs', () => {
    for (const p of [
      '/api/lidarr/add',
      '/api/metube/add',
      '/api/downloads/queue',
      '/api/playlists/import',
      '/api/admin/stats',
      '/api/speakers/play',
      '/api/music-identity',
      '/api/auth/sign-up/email',
      '/api/auth/change-password',
      '/api/auth/delete-user',
      '/api/auth/two-factor/enable',
      '/api/auth/admin/set-role',
    ]) {
      expect(demoBlock(p), p).toEqual({ kind: 'api', path: p });
    }
  });

  it('lets the player, library, likes, playlists and sign-in through', () => {
    for (const p of [
      '/api/navidrome/rest/stream',
      '/api/navidrome/star',
      '/api/playlists',
      '/api/playlists/abc/songs',
      '/api/ai-dj/recommendations',
      '/api/auth/sign-in/email',
      '/api/auth/get-session',
      '/api/auth/sign-out',
      '/api/demo/guest',
      '/dashboard',
      '/credits',
    ]) {
      expect(demoBlock(p), p).toBeNull();
    }
  });

  it('does not block paths that merely start with a blocked name', () => {
    expect(demoBlock('/api/adminx')).toBeNull();
    expect(demoBlock('/api/playlists/imported-list')).toBeNull();
  });

  it('sees through encoding, doubled slashes, dot segments and case', () => {
    expect(demoBlock('/api/%6cidarr/add')?.kind).toBe('api');
    expect(demoBlock('/api//lidarr/add')?.kind).toBe('api');
    expect(demoBlock('/api/playlists/../lidarr/add')?.kind).toBe('api');
    expect(demoBlock('/api/playlists/%2e%2e/lidarr')?.kind).toBe('api');
    expect(demoBlock('/API/Lidarr/add')?.kind).toBe('api');
    expect(demoBlock('/api/lidarr/')?.kind).toBe('api');
    expect(demoBlock('/api/%E0%A4%A')?.kind).toBe('api'); // undecodable: refuse
  });

  it('sends blocked pages back', () => {
    expect(demoBlock('/admin')).toEqual({ kind: 'page', path: '/admin' });
    expect(demoBlock('/downloads/history')?.kind).toBe('page');
    expect(demoBlock('/settings/services')?.kind).toBe('page');
    expect(demoBlock('/settings')).toBeNull();
  });
});

describe('helpers', () => {
  it('normalisePath', () => {
    expect(normalisePath('/a//b/./c/../d/')).toBe('/a/b/d');
    expect(normalisePath('/')).toBe('/');
  });
  it('isGuestEmail', () => {
    expect(isGuestEmail('guest-1a2b@guest.aidj-demo.invalid')).toBe(true);
    expect(isGuestEmail('juan@appahouse.com')).toBe(false);
    expect(isGuestEmail(undefined)).toBe(false);
  });
});
