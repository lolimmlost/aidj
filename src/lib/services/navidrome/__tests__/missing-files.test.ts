import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every list query must leave out songs whose file is gone: queued, they fail to load and abort
// the crossfade into them (prod 2026-11-30: a superseded MeTube copy of "My Love (Rework)").
const apiFetch = vi.fn(async (_url: string) => [] as unknown[]);
vi.mock('../core', () => ({
  apiFetch: (url: string) => apiFetch(url),
  getAuthToken: vi.fn(),
  waitForRateLimit: vi.fn(),
}));
vi.mock('@/lib/config/config', () => ({ getConfig: () => ({}) }));

const lib = await import('../library');

describe('list queries skip missing files', () => {
  beforeEach(() => apiFetch.mockClear());

  it.each([
    ['getAlbums', () => lib.getAlbums('ar1')],
    ['getSongs', () => lib.getSongs('al1')],
    ['getSongsByArtist', () => lib.getSongsByArtist('ar1')],
    ['getSongsGlobal', () => lib.getSongsGlobal()],
    ['getRandomSongs', () => lib.getRandomSongs(10)],
  ])('%s asks for missing=false', async (_name, call) => {
    await call();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(String(apiFetch.mock.calls[0][0])).toContain('missing=false');
  });

  it('lookups by id still see missing songs (reference checks need them)', async () => {
    await lib.getSongsByIds(['a', 'b']);
    expect(String(apiFetch.mock.calls[0][0])).not.toContain('missing=');
  });
});
