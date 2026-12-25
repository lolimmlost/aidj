import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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

import { getSongsByIds, search, apiFetch, getAuthToken } from '../navidrome';
import { repointSongId } from '../song-repoint';
import { reconcileLibrary } from '../library-reconciliation';
import {
  ALL_FIXTURES,
  FALSE_MATCHES_255,
  MISSES_255,
  MISSES_652,
  foundBySearch3,
} from '@/lib/utils/__tests__/song-matching-fixtures';

// The 2026-09-30 case: a retagged song read as dead mid-scan and the matcher
// found a same-length song by another artist.
const DEAD = 'QHbiuD3WLQt8UNkiBWtqI8';
const LIVE = 'live-match';

let scanning: boolean[]; // successive getScanStatus answers; the last one repeats
let deadStream: boolean; // whether DEAD's stream currently fails
const goneFiles = new Set<string>(); // other songs whose stream fails

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/getScanStatus')) {
      const s = scanning.length > 1 ? scanning.shift()! : scanning[0];
      return { json: async () => ({ 'subsonic-response': { status: 'ok', scanStatus: { scanning: s } } }) };
    }
    if (url.includes('/stream')) {
      const id = new URL(url).searchParams.get('id') ?? '';
      const dead = id === DEAD ? deadStream : goneFiles.has(id);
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

interface LibrarySong {
  id: string;
  artist?: string | null;
  title?: string | null;
  album?: string | null;
  duration?: number | null;
  createdAt?: string;
}

/** Answers as Navidrome does: search3 wants every word, and `search` rounds lengths down and drops the dates. */
function stubLibrary(songs: LibrarySong[]) {
  vi.mocked(search).mockImplementation(async (query, start = 0, limit = 50) =>
    songs
      .filter((s) => foundBySearch3(query, s))
      .slice(start, start + limit)
      .map(({ id, artist, title, album, duration }) => ({
        id, name: title, title, artist: artist || 'Unknown Artist', album, duration: Math.floor(duration ?? 0),
      })) as never
  );
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    const asked = new URL(url, 'http://nd').searchParams;
    const title = (s: LibrarySong) => (s.title ?? '').toLowerCase();
    return songs
      .filter((s) => title(s).includes((asked.get('title') ?? '').toLowerCase()))
      .sort((a, b) => title(a).localeCompare(title(b)) || a.id.localeCompare(b.id))
      .slice(0, Number(asked.get('_end'))) as never;
  });
}

// #255, #652: which song takes a dead one's place. The rules are tested in song-matching.test.ts; here it is
// the whole run, with the searches that have to find the song first.
describe('finding the live copy', () => {
  let logged: string[];

  /** A dead playlist song, as cached. Without a length, Navidrome has forgotten it (#652). */
  function deadSong(cached: string, duration?: number | null) {
    selectResults.length = 0;
    selectResults.push([], [], [{ songId: DEAD, playlistId: 'pl1', songArtistTitle: cached }]);
    vi.mocked(getSongsByIds).mockResolvedValue((duration ? [{ id: DEAD, duration }] : []) as never);
  }
  const movedTo = () => vi.mocked(repointSongId).mock.calls.map(([call]) => call.newId);

  beforeEach(() => {
    vi.clearAllMocks();
    goneFiles.clear();
    scanning = [false];
    deadStream = true;
    stubFetch();
    vi.mocked(repointSongId).mockResolvedValue({} as never);
    vi.mocked(getAuthToken).mockResolvedValue('jwt');
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logged.push(line));
  });
  afterEach(() => {
    vi.mocked(console.log).mockRestore();
  });

  const cached = [...MISSES_255, ...MISSES_652, ...FALSE_MATCHES_255];
  it.each(cached)('$from: "$wanted.artist - $wanted.title", with "$found.artist - $found.title" in the library', async (f) => {
    deadSong(`${f.wanted.artist} - ${f.wanted.title}`, f.wanted.duration);
    stubLibrary([{ id: LIVE, ...f.found }]);
    const r = await reconcileLibrary('u1');
    expect(movedTo()).toEqual(f.expect.repoint === 'yes' ? [LIVE] : []);
    expect(r).toMatchObject(f.expect.repoint === 'yes' ? { remapped: 1, notFound: 0 } : { remapped: 0, notFound: 1 });
  });

  // A liked song has its artist and title apart, but never an album.
  const liked = ALL_FIXTURES.filter((f) => f.expect.repoint && !f.wanted.album);
  it.each(liked)('$from, liked: "$wanted.artist - $wanted.title" and "$found.artist - $found.title"', async (f) => {
    deadSong('', f.wanted.duration);
    selectResults[0] = [{ songId: DEAD, artist: f.wanted.artist, title: f.wanted.title }];
    selectResults[2] = [];
    stubLibrary([{ id: LIVE, ...f.found }]);
    await reconcileLibrary('u1');
    expect(movedTo()).toEqual(f.expect.repoint === 'yes' ? [LIVE] : []);
  });

  it('takes the copy with the same length, whatever order the library lists them in (#255)', async () => {
    const copies = [
      { id: 'flac', artist: 'Wax Motif', title: 'Skank N Flex', album: 'Skank N Flex', duration: 200.74 },
      { id: 'mp3-b', artist: 'Wax Motif', title: 'Skank N Flex', album: 'Skank N Flex', duration: 201.05 },
      { id: 'mp3-a', artist: 'Wax Motif', title: 'Skank N Flex', album: 'Skank N Flex', duration: 201.05 },
    ];
    for (const library of [copies, [...copies].reverse()]) {
      vi.mocked(repointSongId).mockClear();
      deadSong('Wax Motif & Taiki Nulight - Skank n Flex ft. Scrufizzer', 201.05);
      stubLibrary(library);
      await reconcileLibrary('u1');
      expect(movedTo()).toEqual(['mp3-a']);
    }
  });

  it('knows a file that was retagged with another artist by its exact length, and takes it before an old copy (#255)', async () => {
    deadSong('Insurgent Ft. Redapt - Release Me', 159.02);
    stubLibrary([
      { id: 'a-old', artist: 'civilian', title: 'release me', album: 'release me', duration: 159.02, createdAt: '2026-07-02T10:00:00Z' },
      { id: 'b-retagged', artist: 'civillian', title: 'Release Me', album: 'Release Me', duration: 159.02, createdAt: '2026-10-01T22:00:00Z' },
      { id: 'c-other', artist: 'Agnes', title: 'Release Me', album: 'Dance Love Pop', duration: 160.3 },
    ]);
    await reconcileLibrary('u1');
    expect(movedTo()).toEqual(['b-retagged']);
  });

  it('never takes another song of an album that is named after the dead one', async () => {
    // search3 looks in album names too, so the title alone finds the whole album.
    deadSong('Humble Goods - Wavelengths', 171.4);
    stubLibrary([
      { id: 'cnxn', artist: 'Humble Goods', title: 'Cnxn', album: 'Wavelengths', duration: 171.4 },
      { id: 'verve', artist: 'Humble Goods', title: 'Verve', album: 'Wavelengths', duration: 190.1 },
    ]);
    const r = await reconcileLibrary('u1');
    expect(movedTo()).toEqual([]);
    expect(r.missingFromLibrary).toEqual([{ oldId: DEAD, artist: 'Humble Goods', title: 'Wavelengths', source: 'playlist_songs' }]);
  });

  it('never takes just any song of that name when the artist is not known', async () => {
    deadSong('Home');
    stubLibrary([{ id: LIVE, artist: 'Somebody', title: 'Home', duration: 200.12 }]);
    await reconcileLibrary('u1');
    expect(movedTo()).toEqual([]);
  });

  it('passes over a copy whose file is gone too', async () => {
    deadSong('Coopex - More Than Friends', 161.21);
    goneFiles.add('a-gone');
    stubLibrary([
      { id: 'a-gone', artist: 'Coopex', title: 'More Than Friends', duration: 161.21 },
      { id: 'b-here', artist: 'Coopex', title: 'More Than Friends', duration: 161.21 },
    ]);
    await reconcileLibrary('u1');
    expect(movedTo()).toEqual(['b-here']);
  });

  it('stops searching at the first match, and waits for its turn rather than give up', async () => {
    deadSong('SUNDOZER - Warlock (Music Video)', 216.82);
    stubLibrary([{ id: LIVE, artist: 'SUNDOZER', title: 'Warlock', duration: 216.82 }]);
    await reconcileLibrary('u1');
    expect(vi.mocked(search).mock.calls).toEqual([
      ['SUNDOZER Warlock', 0, 50, { rateLimitKey: 'reconcile-search', rateLimitMaxWaitMs: 60_000 }],
    ]);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('says in the log why it is a match, and what came closest when it is none', async () => {
    deadSong('SUNDOZER - Warlock (Music Video)', 216.82);
    stubLibrary([{ id: LIVE, artist: 'SUNDOZER', title: 'Warlock', duration: 216.82 }]);
    await reconcileLibrary('u1');
    expect(logged).toContain(
      `[LibraryReconciliation] Match: "SUNDOZER - Warlock (Music Video)" → "SUNDOZER - Warlock" (${LIVE}): same title, same artist, same length`
    );

    deadSong('Operators - Cold Light');
    stubLibrary([{ id: LIVE, artist: 'Operators', title: 'Cold Light (Live on KEXP)', duration: 250.5 }]);
    await reconcileLibrary('u1');
    expect(logged).toContain(
      `[LibraryReconciliation] Missing: "Operators - Cold Light" (${DEAD}): closest is "Operators - Cold Light (Live on KEXP)" (${LIVE}): ` +
        'another recording ("" / "Live on KEXP"), same artist, length unknown'
    );

    deadSong('Daft Punk - Fresh');
    stubLibrary([{ id: LIVE, artist: 'Daft Punk', title: 'Around the World', duration: 429.5 }]);
    await reconcileLibrary('u1');
    expect(logged).toContain(`[LibraryReconciliation] Missing: "Daft Punk - Fresh" (${DEAD}): nothing like it in the library`);
  });

  it('counts a song as missing when the search fails, and goes on with the next', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    deadSong('Coopex - More Than Friends');
    vi.mocked(search).mockRejectedValue(new Error('Navidrome is down'));
    const r = await reconcileLibrary('u1');
    expect(r).toMatchObject({ deadIds: 1, remapped: 0, notFound: 1 });
    vi.mocked(console.warn).mockRestore();
  });
});
