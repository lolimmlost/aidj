/**
 * Songs tagged, moved and deleted by Picard: the plugin in tools/picard-plugin, inside the Picard container. New MeTube
 * downloads go into the music folder; songs in the library can stay where they are. On with PICARD_URL and PICARD_KEY.
 *
 * A moved file is a new song to Navidrome, with a new id. So after a save this has Navidrome scan, finds the song by its
 * new place, and moves everybody's likes, plays and playlist rows to it.
 */
import { getConfig } from '@/lib/config/config';
import { db } from '@/lib/db';
import { user } from '@/lib/db/schema';
import { parseRealArtistTitle } from '@/lib/utils/song-artist-title';
import { catchUp } from './library-catch-up';
import { findInLidarr, tellLidarr, wasWrongArtist, type LidarrFile } from './lidarr-correct';
import { apiFetch, buildSubsonicUrl, getAuthToken } from './navidrome/core';
import { getNavidromeUserCreds } from './navidrome-users';
import { loadStarState, repointSongId } from './song-repoint';
import { removeSongReferences } from './song-remove';
import { newTags, sameName, type TagPick } from './tag-fix';

export interface Download {
  path: string; added: number; title: string; artist: string; album: string; genre: string; duration: number;
  search: { artist: string; title: string };
}

/** `message` is for the person. */
export class PicardError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

export const picardIsSetUp = () => !!process.env.PICARD_URL && !!process.env.PICARD_KEY;

async function picard<T>(path: string, body?: unknown): Promise<T> {
  if (!picardIsSetUp()) throw new PicardError('Picard is not set up on this server.', 404);
  let res: Response;
  try {
    res = await fetch(`${process.env.PICARD_URL!.replace(/\/+$/, '')}${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${process.env.PICARD_KEY}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    // A timeout doesn't say whether the file was changed.
    throw new PicardError((e as Error).name === 'TimeoutError' ? "Picard didn't answer in time. Load the list again to see what it did." : "Picard isn't running, or AIDJ can't reach it.");
  }
  const answer = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (res.status === 404 && answer?.message === 'Unknown.') throw new PicardError('The plugin in Picard is too old for this. Update it: tools/picard-plugin/README.md.');
  if (res.status === 401) throw new PicardError("Picard refused AIDJ's key. PICARD_KEY and AIDJ_PICARD_KEY must be the same.");
  if (!res.ok || !answer) throw new PicardError(answer?.message ?? `Picard answered with an error (${res.status}).`, res.status === 404 || res.status === 409 ? res.status : 502);
  return answer;
}

export async function newDownloads(): Promise<Download[]> {
  const { songs } = await picard<{ songs: Omit<Download, 'search'>[] }>('/songs');
  return songs.map((s) => {
    const title = s.title || s.path.split('/').pop()!.replace(/\.[^.]+$/, '');
    return { ...s, title, search: parseRealArtistTitle(s.artist, title) };
  });
}

type Pick = Omit<TagPick, 'songId'>;

const asTags = (pick: Pick, same = false) => Object.fromEntries(Object.entries(newTags(pick, same)).map(([k, v]) => [k, v[0] ?? '']));

export async function saveDownload(path: string, title: string, pick: Pick): Promise<{ id: string; path: string }> {
  const before = await songBefore(path, title);
  const saved = await picard<{ id: string; path: string }>('/save', { path, tags: asTags(pick) });
  follow({ ...before, path: saved.path, artist: pick.artist, title: pick.title });
  return saved;
}

export async function undoDownload(id: string, moved: { path: string; artist: string; title: string }): Promise<{ path: string }> {
  const before = await songBefore(moved.path, moved.title);
  const back = await picard<{ path: string }>('/undo', { id });
  follow({ ...before, path: back.path, artist: moved.artist, title: moved.title });
  return back;
}

// --- Songs in the library ---

type LibraryRow = { id: string; path?: string; title?: string; name?: string; artist?: string; album?: string; genre?: string; year?: number; missing?: boolean };

async function librarySong(id: string) {
  const [song] = (await apiFetch<LibraryRow[]>(`/api/song?id=${encodeURIComponent(id)}&_start=0&_end=1`).catch(() => { throw new PicardError(NOT_CHANGED); })) ?? [];
  if (!song?.path || song.missing || song.id !== id) throw new PicardError('This song is no longer in the library. Search again.', 404);
  return { ...song, path: song.path, title: song.title || song.name || '', artist: song.artist ?? '' };
}

/** Lidarr only gets told about it, so it never stops a change. What it says is for the person. */
async function withLidarr(tell: boolean, song: { path: string; artist: string }): Promise<(unwanted: boolean) => Promise<string>> {
  if (!tell || !getConfig().lidarrUrl) return async () => '';
  const failed = (e: unknown) => { console.error('[picard] Lidarr:', e); return "Lidarr didn't answer, so it may download the old song again."; };
  let file: LidarrFile | null = null, problem = '';
  try { file = await findInLidarr(song.path, song.artist); } catch (e) { problem = failed(e); }
  return async (unwanted) => problem || (file ? tellLidarr(file, unwanted).catch(failed) : "Lidarr doesn't have this song.");
}

/**
 * A correction on the same album keeps the track number and the like. And what wasn't changed isn't written: Navidrome
 * shows a year for a full date, and one name for several artists or genres.
 */
function correction(pick: Pick, song: LibraryRow & { title: string; artist: string }): Record<string, string> {
  const same = !!song.album && sameName(pick.album || pick.title, song.album) && !wasWrongArtist(song.artist, pick.artist);
  const tags = asTags(pick, same);
  const now = { title: song.title, artist: song.artist, album: song.album, genre: song.genre, date: song.year ? String(song.year) : '' };
  for (const [k, v] of Object.entries(now)) if ((same || k === 'genre') && tags[k] === v) delete tags[k];
  return tags;
}

export async function changeSong(songId: string, pick: Pick, { move, lidarr }: { move: boolean; lidarr: boolean }): Promise<{ id: string; path: string; lidarr: string }> {
  const song = await librarySong(songId);
  const wrong = wasWrongArtist(song.artist, pick.artist);
  const fans = await whoStarred(songId);
  const tell = await withLidarr(lidarr && (wrong || move), song);
  const saved = await picard<{ id: string; path: string }>('/change', { path: song.path, tags: correction(pick, song), move });
  follow({ oldId: songId, fans, path: saved.path, artist: pick.artist, title: pick.title });
  return { ...saved, lidarr: await tell(wrong) };
}

/** From the library by its id, or a new download by its path. */
export async function deleteSong(which: { songId: string } | { path: string; title: string }, lidarr: boolean): Promise<{ id: string; lidarr: string }> {
  const song = 'songId' in which ? await librarySong(which.songId) : { path: which.path, artist: '' };
  const { oldId, fans } = 'songId' in which ? { oldId: which.songId, fans: await whoStarred(which.songId) } : await songBefore(which.path, which.title);
  const tell = await withLidarr(lidarr && 'songId' in which, song);
  const gone = await picard<{ id: string }>('/delete', { path: song.path });
  if (oldId) await removeSongReferences(oldId, fans).catch((e) => console.error('[picard] taking the song out of likes and playlists failed:', e));
  follow({ oldId: null, fans: [], path: song.path, artist: '', title: '' }); // only the scan
  return { id: gone.id, lidarr: await tell(true) };
}

export interface Deleted { id: string; path: string; at: number }
export const deletedSongs = async (): Promise<Deleted[]> => (await picard<{ deleted: Deleted[] }>('/deleted')).deleted;

/** Its likes and playlist places don't come back. */
export async function putBack(id: string): Promise<{ path: string }> {
  const back = await picard<{ path: string }>('/undo', { id });
  follow({ oldId: null, fans: [], path: back.path, artist: '', title: '' });
  return back;
}

// --- Navidrome after a move ---

interface Move { oldId: string | null; fans: string[]; path: string; artist: string; title: string }

/** Both know the file from the same music folder up, but not every mount starts there. */
const samePlace = (a: string, b: string) => { const [x, y] = [a, b].map((p) => `/${p.normalize('NFC')}`); return x.endsWith(y) || y.endsWith(x); };

/** The id of the live song in this place. The words narrow it down; the path decides. */
async function songAt(path: string, words: string): Promise<string | null> {
  const list = await apiFetch<{ id: string; path?: string }[]>(`/api/song?missing=false&_start=0&_end=200&title=${encodeURIComponent(words)}`);
  return (list ?? []).find((s) => s.path && samePlace(s.path, path))?.id ?? null;
}

/**
 * The song as it is now, and who has it starred in Navidrome. Asked before the file moves: afterwards Navidrome shows a
 * star on a missing file to its admin only. If Navidrome doesn't answer the file stays where it is, so no like gets lost.
 */
async function songBefore(path: string, words: string): Promise<{ oldId: string | null; fans: string[] }> {
  try {
    const oldId = await songAt(path, words);
    return { oldId, fans: oldId ? await whoStarred(oldId) : [] };
  } catch (e) {
    if (e instanceof PicardError) throw e;
    console.error('[picard] looking the song up failed:', e);
    throw new PicardError(NOT_CHANGED);
  }
}

const NOT_CHANGED = "Navidrome didn't answer, so nothing was changed. Try again.";

async function whoStarred(songId: string): Promise<string[]> {
  try {
    const fans = await Promise.all((await db.select({ id: user.id }).from(user)).map(async ({ id }) => {
      const creds = await getNavidromeUserCreds(id);
      const stars = creds && (await loadStarState(creds).catch(() => null)); // one broken account must not stop everybody
      return stars?.starred.has(songId) ? [id] : [];
    }));
    return fans.flat();
  } catch (e) {
    console.error('[picard] looking up who likes the song failed:', e);
    throw new PicardError(NOT_CHANGED);
  }
}

async function subsonic(endpoint: string): Promise<{ scanStatus?: { scanning?: boolean } } | undefined> {
  await getAuthToken(); // the url is signed with it
  const res = await fetch(buildSubsonicUrl(endpoint).toString(), { signal: AbortSignal.timeout(15_000) });
  return ((await res.json()) as { 'subsonic-response'?: { scanStatus?: { scanning?: boolean } } })['subsonic-response'];
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Several saves in a row share a scan. Runs after the answer went out, so nobody waits for it. */
let moves: Move[] = [];
let running: Promise<void> | null = null;
let lastOne: ReturnType<typeof setTimeout> | undefined;
let catchingUp: Promise<void> = Promise.resolve();
function follow(move: Move): void {
  moves.push(move);
  clearTimeout(lastOne);
  running ??= (async () => {
    while (moves.length) {
      await wait(SETTLE_MS);
      const batch = moves;
      moves = [];
      await afterMoves(batch).catch((e) => console.error('[picard] following moved songs failed:', e));
    }
  })().finally(() => {
    running = null;
    clearTimeout(lastOne);
    lastOne = setTimeout(() => { catchingUp = catchingUp.then(() => catchUp(scanIsDone)); }, QUIET_MS);
  });
}
const SETTLE_MS = 5_000;
const QUIET_MS = 2 * 60_000; // nothing saved for this long: that was the last one

/** A scan that is running may be past a changed folder already, so what follows a change waits for it to end. */
async function scanIsDone(pause = 3_000): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if ((await subsonic('getScanStatus'))?.scanStatus?.scanning === false) return;
    await wait(pause);
  }
  throw new Error('Navidrome did not finish scanning');
}

/** Exported for the tests. */
export async function afterMoves(batch: Move[], pause = 3_000): Promise<void> {
  await scanIsDone(pause);
  await subsonic('startScan');
  await wait(pause);
  await scanIsDone(pause);
  for (const { oldId, fans, path, artist, title } of batch) {
    if (!oldId) continue; // it was never in the library
    try {
      const newId = await songAt(path, title);
      if (!newId) { console.warn(`[picard] "${artist} - ${title}" is not in the library after the scan`); continue; }
      if (newId !== oldId) await moveForEverybody(oldId, newId, fans, artist, title);
    } catch (e) {
      console.error(`[picard] moving likes and plays of "${artist} - ${title}" failed:`, e);
    }
  }
}

async function moveForEverybody(oldId: string, newId: string, fans: string[], artist: string, title: string): Promise<void> {
  for (const { id: userId } of await db.select({ id: user.id }).from(user)) {
    const creds = await getNavidromeUserCreds(userId).catch(() => null);
    // Without an account of their own only the rows move: the calls to Navidrome would go to the admin's account.
    const stars = creds ? await loadStarState(creds).catch(() => null) : null;
    if (stars && fans.includes(userId)) stars.starred.add(oldId);
    await repointSongId({ userId, oldId, newId, artist, title, creds, stars: stars ?? undefined, navidrome: !!creds }).catch((e) => console.error('[picard] repoint failed for one user:', e));
  }
}
