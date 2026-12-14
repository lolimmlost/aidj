import { describe, it, expect, vi, beforeEach } from 'vitest';

// Each db.select() answers the next queued result set, whatever chain follows it
// (liked, feedback, playlist rows — the order reconcileLibrary issues them).
const selectResults: unknown[][] = [];
vi.mock('@/lib/db', () => ({
  db: {
    select: vi.fn(() => {
      const rows = selectResults.shift() ?? [];
      const chain: Record<string, unknown> = {};
      for (const m of ['from', 'where', 'innerJoin', 'orderBy', 'limit']) chain[m] = () => chain;
      chain.then = (resolve: (v: unknown) => unknown) => resolve(rows);
      return chain;
    }),
  },
}));
vi.mock('../navidrome', () => ({
  getSongsByIds: vi.fn(),
  search: vi.fn(),
  apiFetch: vi.fn(),
  getAuthToken: vi.fn(async () => 'jwt'),
  buildSubsonicUrl: (endpoint: string) => new URL(`http://nd/rest/${endpoint}`),
}));
vi.mock('../navidrome-users', () => ({ getNavidromeUserCreds: vi.fn(async () => null) }));
vi.mock('../song-repoint', () => ({
  repointSongId: vi.fn(),
  describeRepoint: () => ['playlist_songs×1'],
  loadStarState: vi.fn(async () => ({ starred: new Set(), ghosts: new Set() })),
}));

import { getSongsByIds, search, getAuthToken } from '../navidrome';
import { repointSongId } from '../song-repoint';
import { reconcileLibrary, cleanReconcileTitle } from '../library-reconciliation';
import { parseArtistTitle } from '@/lib/utils/song-artist-title';

// The 2026-09-30 case: a retagged song read as dead mid-scan and the matcher
// found a same-length song by another artist.
const DEAD = 'QHbiuD3WLQt8UNkiBWtqI8';
const LIVE = 'live-match';

let scanning: boolean[]; // successive getScanStatus answers; the last one repeats
let deadStream: boolean; // whether DEAD's stream currently fails

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/getScanStatus')) {
      const s = scanning.length > 1 ? scanning.shift()! : scanning[0];
      return { json: async () => ({ 'subsonic-response': { status: 'ok', scanStatus: { scanning: s } } }) };
    }
    if (url.includes('/stream')) {
      const dead = url.includes(`id=${DEAD}`) && deadStream;
      return { headers: new Headers({ 'content-type': dead ? 'text/xml' : 'audio/mpeg' }) };
    }
    return { json: async () => ({}) }; // startScan
  }));
}

describe('reconcileLibrary scan guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectResults.length = 0;
    selectResults.push([], [], [{ songId: DEAD, playlistId: 'pl1', songArtistTitle: 'Deep Sea Arcade - Outlaw' }]);
    scanning = [false];
    deadStream = true;
    stubFetch();
    // Detection: metadata still resolves (Navidrome keeps it), the stream is what fails.
    vi.mocked(getSongsByIds).mockResolvedValue([{ id: DEAD, duration: 225.62 }] as never);
    vi.mocked(search).mockResolvedValue([{ id: LIVE, artist: 'Deep Sea Arcade', title: 'Outlaw', name: 'Outlaw' }] as never);
    vi.mocked(repointSongId).mockResolvedValue({} as never);
    vi.mocked(getAuthToken).mockResolvedValue('jwt');
  });

  it('repoints a dead id when no scan is running and it is still dead on re-check', async () => {
    const r = await reconcileLibrary('u1');
    expect(repointSongId).toHaveBeenCalledWith(expect.objectContaining({ oldId: DEAD, newId: LIVE }));
    expect(r).toMatchObject({ deadIds: 1, remapped: 1, revived: 0, skipped: undefined });
  });

  it('skips the whole run while Navidrome is scanning — reads nothing, writes nothing', async () => {
    scanning = [true];
    const r = await reconcileLibrary('u1');
    expect(r).toMatchObject({ skipped: 'scan_in_progress', checkedIds: 0, remapped: 0 });
    expect(getSongsByIds).not.toHaveBeenCalled();
    expect(repointSongId).not.toHaveBeenCalled();
  });

  it('treats an unreadable scan status as scanning', async () => {
    vi.mocked(fetch).mockImplementation(async () => {
      throw new Error('ECONNREFUSED');
    });
    const r = await reconcileLibrary('u1');
    expect(r.skipped).toBe('scan_in_progress');
    expect(repointSongId).not.toHaveBeenCalled();
  });

  it('logs in before the scan check — the first call of a run has no cached token', async () => {
    const order: string[] = [];
    vi.mocked(getAuthToken).mockImplementation(async () => {
      order.push('auth');
      return 'jwt';
    });
    const realFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url) => {
      order.push(String(url).includes('getScanStatus') ? 'scan' : 'other');
      return realFetch(url as string);
    });
    await reconcileLibrary('u1');
    expect(order.slice(0, 2)).toEqual(['auth', 'scan']);
  });

  it('treats a Subsonic auth error on the scan check as scanning', async () => {
    vi.mocked(fetch).mockImplementation(async () => ({
      json: async () => ({ 'subsonic-response': { status: 'failed', error: { code: 40, message: 'Wrong username or password' } } }),
    }) as never);
    const r = await reconcileLibrary('u1');
    expect(r.skipped).toBe('scan_in_progress');
    expect(repointSongId).not.toHaveBeenCalled();
  });

  it('stops before writing when a scan starts mid-run', async () => {
    scanning = [false, true]; // idle at the start, scanning by the pre-write re-check
    const r = await reconcileLibrary('u1');
    expect(r).toMatchObject({ deadIds: 1, remapped: 0, skipped: 'scan_in_progress' });
    expect(repointSongId).not.toHaveBeenCalled();
  });

  it('leaves an id alone when it streams again by the pre-write re-check', async () => {
    const realFetch = vi.mocked(fetch).getMockImplementation()!;
    let streamChecks = 0;
    vi.mocked(fetch).mockImplementation(async (url) => {
      // First stream check (detection) fails; later ones succeed — the file is back.
      if (String(url).includes(`/stream`) && String(url).includes(`id=${DEAD}`)) deadStream = streamChecks++ === 0;
      return realFetch(url as string);
    });
    const r = await reconcileLibrary('u1');
    expect(r).toMatchObject({ deadIds: 1, remapped: 0, revived: 1 });
    expect(repointSongId).not.toHaveBeenCalled();
  });

  it('leaves an id alone when its metadata resolves again (Navidrome kept the id)', async () => {
    // Detection: gone from the API entirely. Re-check: back, and streaming.
    vi.mocked(getSongsByIds)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValue([{ id: DEAD }] as never);
    deadStream = false;
    const r = await reconcileLibrary('u1');
    expect(r).toMatchObject({ deadIds: 1, revived: 1, remapped: 0 });
    expect(repointSongId).not.toHaveBeenCalled();
  });
});

describe('getReconciliationManager across module copies (#267)', () => {
  it('returns the same manager from a second copy of the module', async () => {
    // Prod loads this module twice (server.ts from source, routes from the
    // bundle). The boot hook initializes one copy; the Tasks trigger reads the
    // other — they must be the same manager or the trigger sees "Not initialized".
    vi.resetModules();
    const first = await import('../library-reconciliation');
    vi.resetModules();
    const second = await import('../library-reconciliation');
    expect(second).not.toBe(first); // genuinely two module instances
    expect(second.getReconciliationManager()).toBe(first.getReconciliationManager());
  });
});

// #237: the cached title kept YouTube's video tags, the library entry doesn't,
// so the artist + title search missed six songs that were in the library.
describe('cleanReconcileTitle (#237)', () => {
  it.each([
    ['GW Harrison - Big Bad City (Official Audio)', 'Big Bad City'],
    ['RuslanSilvr - Lighter (Official Video)', 'Lighter'],
    ['Greg Gonz - Oversimplified (Official Music Video)', 'Oversimplified'],
    ['SUNDOZER - Warlock (Music Video)', 'Warlock'],
    ['ero808 x NXSTY - BAG IT UP (Official Music Video)', 'BAG IT UP'],
  ])('cached %j searches with %j', (cached, expected) => {
    // The path reconciliation takes: split the cached string, then clean the title.
    expect(cleanReconcileTitle(parseArtistTitle(cached).title)).toBe(expected);
  });

  it.each([
    ['Song (Official Audio)', 'Song'],
    ['Song [Official Video]', 'Song'],
    ['Song (official music video)', 'Song'],
    ['Song [Music Video]', 'Song'],
    ['Song (Lyric Video)', 'Song'],
    ['Song [Official Lyric Video]', 'Song'],
    ['Song (Visualizer)', 'Song'],
    ['Song (Visualiser)', 'Song'],
    ['Song (Audio)', 'Song'],
    ['Song (Lyrics)', 'Song'],
    ['Song (Lyric)', 'Song'],
    ['Song (Official Video) (Remastered 2011)', 'Song'],
  ])('strips the tag from %j', (title, expected) => {
    expect(cleanReconcileTitle(title)).toBe(expected);
  });

  it.each([
    ['Song (Live)', 'Song (Live)'],
    ['Song (Acoustic)', 'Song (Acoustic)'],
    ['Song (feat. Someone)', 'Song (feat. Someone)'],
    ['Audio Song', 'Audio Song'],
    ['Video Killed the Radio Star', 'Video Killed the Radio Star'],
  ])('keeps %j as it is', (title, expected) => {
    expect(cleanReconcileTitle(title)).toBe(expected);
  });

  it('keeps the remaster and deluxe stripping', () => {
    expect(cleanReconcileTitle('Song (Remastered 2009)')).toBe('Song');
    expect(cleanReconcileTitle('Song [Deluxe Edition]')).toBe('Song');
    expect(cleanReconcileTitle('Song - 2011 Remaster')).toBe('Song');
  });

  it('falls back to the original title when nothing would be left', () => {
    expect(cleanReconcileTitle('(Official Video)')).toBe('(Official Video)');
  });
});
