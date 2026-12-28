import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { pickAlbum, queueToLidarr, timing } from '../lidarr-downloader';

// Minimal in-memory Lidarr: one artist with four albums.
type Album = { id: number; title: string; foreignAlbumId: string; monitored: boolean; artistId: number; statistics: { percentOfTracks: number } };
let albums: Album[];
let lookup: { artistName: string; foreignArtistId: string }[];
type Artist = { id: number; artistName: string; foreignArtistId: string; monitored: boolean; monitorNewItems: string };
let artists: Artist[];
let tracks: { albumId: number; artistId: number; title: string }[];
/** What Lidarr finds out about an artist that is new to it, and how many looks that takes. */
let discography: Record<string, { title: string; songs: string[] }[]>;
let busyFor = 0;
const BASE = 'http://lidarr.test';

function fakeLidarr(url: string, init?: RequestInit): Response {
  const u = new URL(url);
  const path = u.pathname.replace('/api/v1', '');
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
  const method = init?.method ?? 'GET';
  if (path === '/rootfolder') return json([{ path: '/music' }]);
  if (path === '/qualityprofile' || path === '/metadataprofile') return json([{ id: 1 }]);
  if (path === '/artist/lookup') return json(lookup);
  if (path === '/artist' && method === 'GET') return json(artists);
  if (path === '/artist' && method === 'POST') {
    const id = 100 + artists.length;
    const artist = { ...JSON.parse(String(init!.body)), id, monitored: false };
    artists.push(artist);
    (discography[artist.foreignArtistId] ?? []).forEach((d, i) => {
      albums.push({ id: id * 10 + i, title: d.title, foreignAlbumId: `n${id}${i}`, monitored: false, artistId: id, statistics: { percentOfTracks: 0 } });
      tracks.push(...d.songs.map((title) => ({ albumId: id * 10 + i, artistId: id, title })));
    });
    return json(artist);
  }
  const one = path.match(/^\/artist\/(\d+)$/);
  if (one && method === 'GET') return json(artists.find((a) => a.id === Number(one[1])));
  if (one && method === 'PUT') { artists = artists.map((a) => (a.id === Number(one[1]) ? JSON.parse(String(init!.body)) : a)); return json({}); }
  if (one && method === 'DELETE') { artists = artists.filter((a) => a.id !== Number(one[1])); albums = albums.filter((a) => a.artistId !== Number(one[1])); return json({}); }
  if (path === '/track') return json(tracks.filter((t) => t.artistId === Number(u.searchParams.get('artistId'))));
  if (path === '/command' && method === 'GET') {
    // it is still adding the artist; when that's done, everything new is off
    if (busyFor > 0 && --busyFor === 0) albums = albums.map((a) => (a.artistId >= 100 ? { ...a, monitored: false } : a));
    return json(busyFor > 0 ? [{ name: 'RefreshArtist', status: 'started', body: { artistId: artists.at(-1)!.id } }] : []);
  }
  if (path === '/album' && method === 'GET') {
    const artistId = u.searchParams.get('artistId');
    return json(artistId ? albums.filter((a) => a.artistId === Number(artistId)) : albums);
  }
  const m = path.match(/^\/album\/(\d+)$/);
  if (m && method === 'PUT') {
    const body = JSON.parse(String(init!.body));
    albums = albums.map((a) => (a.id === Number(m[1]) ? { ...a, monitored: body.monitored } : a));
    return json(body);
  }
  if (path === '/command') return json({ id: 1 });
  return new Response('not found', { status: 404 });
}

const monitored = () => albums.filter((a) => a.monitored).map((a) => a.title).sort();

describe('queueToLidarr monitoring', () => {
  beforeEach(() => {
    process.env.LIDARR_URL = BASE;
    process.env.LIDARR_API_KEY = 'k';
    timing.pauseMs = 0;
    busyFor = 0;
    lookup = [{ artistName: 'Guts', foreignArtistId: 'mb-guts' }];
    artists = [
      { id: 7, artistName: 'Guts', foreignArtistId: 'mb-guts', monitored: true, monitorNewItems: 'none' },
      { id: 8, artistName: 'ДДТ', foreignArtistId: 'mb-ddt', monitored: true, monitorNewItems: 'none' },
      { id: 9, artistName: 'Кино', foreignArtistId: 'mb-kino', monitored: true, monitorNewItems: 'none' },
    ];
    tracks = [];
    discography = {};
    albums = [
      { id: 1, title: 'Paradise for All', foreignAlbumId: 'a1', monitored: false, artistId: 7, statistics: { percentOfTracks: 0 } },
      { id: 2, title: 'Guts (Le Bienheureux)', foreignAlbumId: 'a2', monitored: false, artistId: 7, statistics: { percentOfTracks: 0 } },
      { id: 3, title: 'Hip Hop After All', foreignAlbumId: 'a3', monitored: true, artistId: 7, statistics: { percentOfTracks: 40 } },
      { id: 4, title: 'Unrequested', foreignAlbumId: 'a4', monitored: false, artistId: 7, statistics: { percentOfTracks: 0 } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => fakeLidarr(url, init)));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps every album queued in the same batch for one artist', async () => {
    const r = await queueToLidarr([
      { artist: 'Guts', title: 'Song A', album: 'Paradise for All' },
      { artist: 'Guts', title: 'Song B', album: 'Guts (Le Bienheureux)' },
    ]);
    expect(r.queued).toBe(2);
    expect(monitored()).toEqual(['Guts (Le Bienheureux)', 'Hip Hop After All', 'Paradise for All']);
  });

  it('leaves an album that was already monitored monitored', async () => {
    await queueToLidarr([{ artist: 'Guts', title: 'Song A', album: 'Paradise for All' }]);
    expect(albums.find((a) => a.id === 3)!.monitored).toBe(true);
  });

  it('still unmonitors an album nobody asked for that got turned on mid-run', async () => {
    // Simulate a refresh flipping album 4 on after the run's snapshot was taken.
    const real = (globalThis.fetch as ReturnType<typeof vi.fn>).getMockImplementation()!;
    let flipped = false;
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init?: RequestInit) => {
      const res = await real(url, init);
      if (!flipped && init?.method === 'PUT' && /\/album\/1$/.test(url)) {
        flipped = true;
        albums = albums.map((a) => (a.id === 4 ? { ...a, monitored: true } : a));
      }
      return res;
    });
    await queueToLidarr([{ artist: 'Guts', title: 'Song A', album: 'Paradise for All' }]);
    expect(albums.find((a) => a.id === 4)!.monitored).toBe(false);
  });

  it('picks the right non-Latin artist instead of the first one (#263)', async () => {
    // Both names used to normalize to "" and score 100, so the first result won.
    lookup = [
      { artistName: 'ДДТ', foreignArtistId: 'mb-ddt' },
      { artistName: 'Кино', foreignArtistId: 'mb-kino' },
    ];
    albums.push(
      { id: 5, title: 'Группа крови', foreignAlbumId: 'a5', monitored: false, artistId: 9, statistics: { percentOfTracks: 0 } },
      { id: 6, title: 'Чёрный пёс Петербург', foreignAlbumId: 'a6', monitored: false, artistId: 8, statistics: { percentOfTracks: 0 } },
    );
    const r = await queueToLidarr([{ artist: 'Кино', title: 'Группа крови', album: 'Группа крови' }]);
    expect(r.queued).toBe(1);
    expect(albums.find((a) => a.id === 5)!.monitored).toBe(true);
    expect(albums.find((a) => a.id === 6)!.monitored).toBe(false);
  });

  it('gets nothing instead of another album, and lets go of an artist added for nothing', async () => {
    lookup = [{ artistName: 'Fisher', foreignArtistId: 'mb-fisher' }];
    discography = { 'mb-fisher': [{ title: 'True North', songs: ['One', 'Two'] }] };
    const r = await queueToLidarr([
      { artist: 'FISHER', title: 'Rain', album: 'Rain' },
      { artist: 'FISHER', title: 'Ocean', album: 'Ocean' },
    ]);
    expect([r.queued, r.failed]).toEqual([0, 2]);
    expect(r.failedSongs.map((x) => x.title)).toEqual(['Rain', 'Ocean']);
    expect(monitored()).toEqual(['Hip Hop After All']);
    expect(artists.map((a) => a.artistName)).not.toContain('Fisher');
  });

  it('gets the album that has the song, whatever its name, and leaves artists it knew alone', async () => {
    tracks = [{ albumId: 4, artistId: 7, title: 'Song Z' }];
    const r = await queueToLidarr([{ artist: 'Guts', title: 'Song Z', album: 'Song Z' }, { artist: 'Guts', title: 'Nowhere', album: 'Nowhere' }]);
    expect([r.queued, r.failed]).toEqual([1, 1]);
    expect(monitored()).toEqual(['Hip Hop After All', 'Unrequested']);
    expect(artists).toHaveLength(3);
  });

  it("isn't content with an artist of nearly the same name", async () => {
    for (const [wanted, there] of [['STYRO', 'Styro2000'], ['Camp Blu', 'Camp Lo'], ['Ford Chupik', 'Ford'], ['MAPLO', 'Malo'], ['Evenity', 'Eventyr'], ['Devvy Dub', 'Devy D'], ['That Franco', 'that dog.']]) {
      lookup = [{ artistName: there, foreignArtistId: `mb-${there}` }];
      const r = await queueToLidarr([{ artist: wanted, title: 'x', album: 'x' }]);
      expect(r.errors, wanted).toEqual([`Artist not found: ${wanted} (closest: ${there})`]);
    }
    expect(artists).toHaveLength(3);
    // spelled another way it is the same one
    lookup = [{ artistName: 'The Guts', foreignArtistId: 'mb-guts' }];
    expect((await queueToLidarr([{ artist: 'Guts', title: 'A', album: 'Paradise for All' }])).queued).toBe(1);
  });

  it('waits until Lidarr has added an artist: at the end of that it turns every album off', async () => {
    lookup = [{ artistName: 'Cocteau Twins', foreignArtistId: 'mb-ct' }];
    discography = { 'mb-ct': [{ title: 'Treasure', songs: ['Lorelei'] }, { title: 'Heaven or Las Vegas', songs: ['Cherry‐Coloured Funk'] }] };
    busyFor = 3;
    const r = await queueToLidarr([{ artist: 'Cocteau Twins', title: 'Cherry-coloured Funk', album: 'Heaven or Las Vegas' }]);
    expect(r.queued).toBe(1);
    expect(monitored()).toEqual(['Heaven or Las Vegas', 'Hip Hop After All']);
    expect(artists.at(-1)).toMatchObject({ artistName: 'Cocteau Twins', monitored: true });
  });
});

describe('the album for a song, from a real import', () => {
  const pick = (title: string, album: string | undefined, there: Record<string, string[]>) => {
    const names = Object.keys(there);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    return pickAlbum(names.map((n, id) => ({ id, title: n })), names.flatMap((n, albumId) => there[n].map((t) => ({ albumId, title: t }))), { title, album })?.title ?? null;
  };
  it.each([
    // the album the playlist names, spelled this way or that
    ['Night Ride', 'City Club', { 'City Club': [], 'Chinese Fountain': [] }, 'City Club'],
    ['Fall In Love Again', 'Voices (Expanded Edition)', { Three: [], Voices: [] }, 'Voices'],
    ['What Once Was', "Songs of Her's", { 'Songs of Her’s': [], 'Invitation to Her’s': [] }, 'Songs of Her’s'],
    ['Legacy - Extended Mix', 'Legacy', { 'Comfort in Chaos': [], Legacy: [] }, 'Legacy'],
    // the only album there is, and it does have the song
    ['areyougoingtobehere', 'areyougoingtobehere', { '999': ['areyougoingtobehere'] }, '999'],
    // and those it used to get: the right artist, but the song isn't on it
    ['Rain', 'Rain', { 'True North': ['Something else'] }, null],
    ['Motels', 'Motels', { 'PRATTS & PAIN': ['Fried Rice'], hickey: [] }, null],
    ['Pick U Up on Sunday', 'Pick U Up on Sunday', { 'Blueberry Faygo': ['Blueberry Faygo'], 'Northsbest': [] }, null],
    ['Make Believe', 'Make Believe', { Heart: ['Heart'] }, null],
    ['Start Again', 'Arlo', { 'Up High in the Night': [] }, null],
    ["I'm A Star", 'Star Power', { 'Rolling Papers II': [], 'Rolling Papers': [] }, null],
    // another version of it is another song
    ['Bass Go - Biscits Remix', 'Bass Go (Biscits Remix)', { 'The Fruity Green': ['Bass Go'] }, null],
  ])('%s (%s)', (title, album, there, expected) => {
    expect(pick(title, album, there as Record<string, string[]>)).toBe(expected);
  });
});
