/**
 * Fix tags: finds what a song in the library really is, and writes the choice as a session file for MusicBrainz
 * Picard. AIDJ changes no music file. Picard opens the session, shows old and new, and saves.
 *
 * A session rather than Picard's -e commands: those can only let Picard guess (SCAN, LOOKUP), and its guess is what's
 * wrong. A session carries the new tags of each file. It could also place a file on a MusicBrainz release, but then
 * Picard has to load that first, which takes long when MusicBrainz is busy, so the ids go in as tags. The format is Picard 3's own (picard/session, version 1): YAML, which JSON is, gzipped.
 */
import { gzipSync } from 'node:zlib';
import { creditedArtists, creditsArtist } from '@/lib/utils/artist-credits';
import { parseRealArtistTitle } from '@/lib/utils/song-artist-title';
import { normalizeGenre } from './genre-hierarchy';
import { apiFetch } from './navidrome/core';
import type { RawSong } from './navidrome/types';

export interface LibrarySong {
  id: string; title: string; artist: string; album: string; genre: string; year: string; duration: number;
  /** What to look for: the title of a YouTube download often holds the artist as well. */
  search: { artist: string; title: string };
  /** Why it is in the list. */
  problems: string[];
}

export interface TagMatch {
  source: 'MusicBrainz' | 'Deezer' | 'iTunes';
  title: string; artist: string; albumArtist: string; album: string; date: string; genre: string; duration: number;
  /** Title, artist and length all agree with the song. */
  sure: boolean;
  recordingId?: string; releaseId?: string; isrc?: string; link: string;
}

export interface TagPick {
  songId: string;
  title: string; artist: string; albumArtist?: string; album?: string; date?: string; genre?: string; isrc?: string;
  recordingId?: string; releaseId?: string;
}

type NativeSong = RawSong & { mbzRecordingID?: string };

const genreOf = (s: NativeSong) => s.genre || (s.genres ?? []).map((g) => g.name).join(', ');

export function toLibrarySong(s: NativeSong): LibrarySong {
  const title = s.title || s.name || '', artist = s.artist ?? '', genre = genreOf(s);
  const problems: string[] = [];
  if (!genre) problems.push('no genre');
  else if (!normalizeGenre(genre)) problems.push(`genre "${genre}"`);
  if (!s.mbzRecordingID) problems.push('not matched to MusicBrainz');
  return { id: s.id, title, artist, album: s.album ?? '', genre, year: s.year ? String(s.year) : '', duration: s.duration ?? 0, search: parseRealArtistTitle(/unknown artist/i.test(artist) ? '' : artist, title), problems };
}

/** Songs by words, or without any the newest ones that need a look. */
export async function songsToFix(words: string): Promise<LibrarySong[]> {
  const q = words.trim();
  const list = await apiFetch<NativeSong[]>(q
    ? `/api/song?missing=false&_start=0&_end=50&_sort=title&_order=ASC&title=${encodeURIComponent(q)}`
    : '/api/song?missing=false&_start=0&_end=500&_sort=createdAt&_order=DESC');
  const songs = (list ?? []).map(toLibrarySong);
  return q ? songs : songs.filter((s) => s.problems.length > 0).slice(0, 100);
}

// --- Looking a song up ---

const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[([](?:feat|ft|with)\b.*?[)\]]/g, '').replace(/\s(?:feat|ft)\..*$/, '').replace(/[^\p{L}\p{N}]+/gu, '');

/** Whether two credits name an artist in common: "A" and "A feat. B" do. */
export const artistsMatch = (a: string, b: string) => creditedArtists(a).some((name) => creditsArtist(b, name));

/** Compares names without case, accents and punctuation. */
export const sameName = (a: string, b: string) => plain(a) === plain(b);

/** The same song on the same album, whatever else its tags say. */
export const isSameSong = (pick: Omit<TagPick, 'songId'>, song: { title?: string; name?: string; artist?: string; album?: string }) =>
  ([[pick.title, song.title || song.name], [pick.artist, song.artist], [pick.album || pick.title, song.album]] as const).every(([a, b]) => plain(a) === plain(b ?? ''));

interface Wanted { artist: string; title: string; duration: number }

function isSure(w: Wanted, m: { title: string; artist: string; duration: number }): boolean {
  return !!plain(w.title) && plain(m.title) === plain(w.title) && creditedArtists(w.artist).some((a) => creditsArtist(m.artist, a)) && !!m.duration && Math.abs(m.duration - w.duration) <= 4;
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { 'User-Agent': 'AIDJ/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

/** MusicBrainz allows one request a second. When it's busy it lets about one in five through and answers 503 to the rest. */
const TRIES = 8;
let lastTurn = Promise.resolve();
async function musicBrainzJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const turn = lastTurn;
    lastTurn = turn.then(() => new Promise((r) => setTimeout(r, 1100)));
    await turn;
    try {
      return await getJson(url);
    } catch (e) {
      if ((e as { status?: number }).status !== 503 || attempt >= TRIES - 1) throw e;
    }
  }
}

interface MbRelease { id: string; 'artist-credit'?: { name: string }[]; title: string; status?: string; date?: string; 'release-group'?: { 'primary-type'?: string; 'secondary-types'?: string[] } }
interface MbRecording { id: string; title: string; length?: number; 'artist-credit'?: { name: string; joinphrase?: string }[]; releases?: MbRelease[]; tags?: { name: string; count: number }[] }

/** The release a song belongs on: an official one, its own rather than a collection, the earliest. */
export function bestRelease(releases: MbRelease[] = []): MbRelease | undefined {
  const rank = (r: MbRelease) => (r.status === 'Official' ? 0 : 2) + (r['release-group']?.['secondary-types']?.length ? 1 : 0);
  return [...releases].sort((a, b) => rank(a) - rank(b) || (a.date || '9').localeCompare(b.date || '9'))[0];
}

const quoted = (s: string) => `"${s.replace(/["\\]/g, ' ').trim()}"`;

async function fromMusicBrainz(w: Wanted): Promise<TagMatch[]> {
  const names = creditedArtists(w.artist).slice(0, 4).map((a) => `artist:${quoted(a)}`);
  const query = [`recording:${quoted(w.title)}`, names.length ? `(${names.join(' OR ')})` : ''].filter(Boolean).join(' AND ');
  const data = (await musicBrainzJson(`https://musicbrainz.org/ws/2/recording?fmt=json&limit=15&query=${encodeURIComponent(query)}`)) as { recordings?: MbRecording[] };
  return (data.recordings ?? []).flatMap((r) => {
    const release = bestRelease(r.releases);
    if (!release) return []; // Picard files a song under a release
    const m = {
      title: r.title, artist: (r['artist-credit'] ?? []).map((c) => c.name + (c.joinphrase ?? '')).join(''), albumArtist: (release['artist-credit'] ?? r['artist-credit'])?.[0]?.name ?? '', album: release.title, date: release.date ?? '',
      genre: [...(r.tags ?? [])].sort((a, b) => b.count - a.count)[0]?.name ?? '', duration: Math.round((r.length ?? 0) / 1000),
    };
    return [{ ...m, source: 'MusicBrainz' as const, sure: isSure(w, m), recordingId: r.id, releaseId: release.id, link: `https://musicbrainz.org/recording/${r.id}` }];
  });
}

async function fromDeezer(w: Wanted): Promise<TagMatch[]> {
  type Hit = { id: number; title: string; duration: number; artist: { name: string }; album: { id: number; title: string } };
  const found = (await getJson(`https://api.deezer.com/search?limit=8&q=${encodeURIComponent(`${w.artist} ${w.title}`)}`)) as { data?: Hit[]; error?: unknown };
  if (found.error) throw new Error('Deezer refused'); // too many questions: it says so with a 200
  const hits = (found.data ?? []).map((h) => ({ h, sure: isSure(w, { title: h.title, artist: h.artist.name, duration: h.duration }) })).sort((a, b) => Number(b.sure) - Number(a.sure)).slice(0, 3);
  return Promise.all(hits.map(async ({ h, sure }) => {
    const [track, album] = await Promise.all([
      getJson(`https://api.deezer.com/track/${h.id}`).catch(() => ({})) as Promise<{ isrc?: string; release_date?: string; contributors?: { name: string }[] }>,
      getJson(`https://api.deezer.com/album/${h.album.id}`).catch(() => ({})) as Promise<{ genres?: { data?: { name: string }[] } }>,
    ]);
    const artists = [...new Set((track.contributors ?? []).map((c) => c.name))];
    return {
      source: 'Deezer' as const, title: h.title, artist: artists.join(', ') || h.artist.name, albumArtist: h.artist.name, album: h.album.title, date: track.release_date ?? '',
      genre: album.genres?.data?.[0]?.name ?? '', duration: h.duration, sure, isrc: track.isrc, link: `https://www.deezer.com/track/${h.id}`,
    };
  }));
}

async function fromITunes(w: Wanted): Promise<TagMatch[]> {
  type Hit = { trackName: string; artistName: string; collectionName?: string; releaseDate?: string; primaryGenreName?: string; trackTimeMillis?: number; trackViewUrl?: string };
  const found = (await getJson(`https://itunes.apple.com/search?entity=song&limit=8&term=${encodeURIComponent(`${w.artist} ${w.title}`)}`)) as { results?: Hit[] };
  return (found.results ?? []).filter((h) => h.trackViewUrl).map((h) => {
    const m = { title: h.trackName, artist: h.artistName, duration: Math.round((h.trackTimeMillis ?? 0) / 1000) };
    return { ...m, source: 'iTunes' as const, albumArtist: h.artistName, album: (h.collectionName ?? '').replace(/ - (Single|EP)$/, ''), date: (h.releaseDate ?? '').slice(0, 10), genre: h.primaryGenreName ?? '', sure: isSure(w, m), link: h.trackViewUrl! };
  }).sort((a, b) => Number(b.sure) - Number(a.sure)).slice(0, 3);
}

/** Sure ones first, MusicBrainz before the shops. `silent` names who didn't answer, so "nothing found" is never a guess. */
export async function findMatches(w: Wanted): Promise<{ matches: TagMatch[]; silent: string[] }> {
  const asked = [['MusicBrainz', fromMusicBrainz], ['Deezer', fromDeezer], ['iTunes', fromITunes]] as const;
  const answers = await Promise.allSettled(asked.map(([, ask]) => ask(w)));
  const matches = answers.flatMap((a) => (a.status === 'fulfilled' ? a.value : []));
  // MusicBrainz often has no genre or date: the shops' for the same song.
  const shops = matches.filter((m) => m.sure && !m.recordingId);
  for (const m of matches) if (m.sure && m.recordingId) for (const key of ['genre', 'date'] as const) m[key] ||= shops.find((x) => x[key])?.[key] ?? '';
  const near = (m: TagMatch) => Math.abs(m.duration - w.duration);
  const rank = (m: TagMatch) => (m.sure ? 0 : 10) + (m.source === 'MusicBrainz' ? 0 : 1);
  return {
    matches: matches.sort((a, b) => rank(a) - rank(b) || near(a) - near(b)).slice(0, 12),
    silent: asked.flatMap(([name], i) => (answers[i].status === 'rejected' ? [name] : [])),
  };
}

// --- The file for Picard ---

/** What belongs to the song and release it was taken for. Empty means "remove" to Picard. The genre stays unless there is a new one. */
const OF_THE_OLD_SONG = ['date', 'originaldate', 'originalyear', 'isrc', 'tracknumber', 'totaltracks', 'discnumber', 'totaldiscs', 'albumsort', 'artistsort', 'albumartistsort', 'artists', 'label', 'catalognumber', 'barcode', 'asin', 'media', 'compilation', 'releasestatus', 'releasetype', 'releasecountry',
  'musicbrainz_recordingid', 'musicbrainz_trackid', 'musicbrainz_albumid', 'musicbrainz_releasegroupid', 'musicbrainz_artistid', 'musicbrainz_albumartistid', 'musicbrainz_workid', 'acoustid_id', 'acoustid_fingerprint'];

/** Where Picard's computer finds the file. `root` is the music folder as seen from there: "/Volumes/music", "M:\\". */
export function pathForPicard(root: string, path: string): string {
  const windows = /^[a-z]:|^\\\\/i.test(root);
  const base = root.trim().replace(/[\\/]+$/, '');
  return windows ? `${base}\\${path.replace(/\//g, '\\')}` : `${base}/${path}`;
}

/** The tags a pick stands for. An empty list takes a tag away. */
export function newTags(pick: Omit<TagPick, 'songId'>, same = false): Record<string, string[]> {
  const tags: Record<string, string[]> = Object.fromEntries(same ? [] : OF_THE_OLD_SONG.map((k) => [k, []]));
  const set = {
    title: pick.title, artist: pick.artist, albumartist: pick.albumArtist || (same ? '' : pick.artist), album: pick.album || pick.title, date: pick.date, genre: pick.genre, isrc: pick.isrc,
    musicbrainz_recordingid: pick.recordingId, musicbrainz_albumid: pick.releaseId,
  };
  for (const [k, v] of Object.entries(set)) if (v) tags[k] = [v];
  return tags;
}

/** `same`: the file is this song on this album already, and only lacks things. Its track number and the like stay. */
export function picardSession(files: { path: string; pick: TagPick; same?: boolean }[]): Buffer {
  const items = files.map(({ path, pick, same }) => ({ file_path: path, location: { type: 'unclustered' }, metadata: { tags: newTags(pick, same) } }));
  // No options: they would overwrite Picard's own settings for renaming, moving and saving.
  const session = { version: 1, items, album_track_overrides: {}, album_overrides: {}, unmatched_albums: [], expanded_albums: [] };
  // JSON lets through a few characters that YAML doesn't.
  const yaml = JSON.stringify(session).replace(/[\u007f-\u009f\u2028\u2029\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return gzipSync(Buffer.from(yaml, 'utf8'));
}

/** The session for these picks. `gone` are songs the library no longer has. */
export async function sessionFor(root: string, picks: TagPick[]): Promise<{ file: Buffer; gone: number }> {
  const ids = picks.map((p) => `id=${encodeURIComponent(p.songId)}`).join('&');
  const songs = new Map(((await apiFetch<(NativeSong & { missing?: boolean })[]>(`/api/song?${ids}&_start=0&_end=${picks.length}`)) ?? []).map((s) => [s.id, s]));
  const files = picks.flatMap((pick) => {
    const song = songs.get(pick.songId);
    if (!song?.path || song.missing) return [];
    return [{ path: pathForPicard(root, song.path), pick, same: isSameSong(pick, song) }];
  });
  return { file: picardSession(files), gone: picks.length - files.length };
}
