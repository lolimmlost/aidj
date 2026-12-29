/**
 * New MeTube downloads, tagged and moved into the music folder by Picard: the plugin in tools/picard-plugin, inside the
 * Picard container. On with PICARD_URL and PICARD_KEY.
 *
 * A moved file is a new song to Navidrome, with a new id. So after a save this has Navidrome scan, finds the song by its
 * new place, and moves everybody's likes, plays and playlist rows to it.
 */
import { db } from '@/lib/db';
import { user } from '@/lib/db/schema';
import { parseRealArtistTitle } from '@/lib/utils/song-artist-title';
import { apiFetch, buildSubsonicUrl, getAuthToken } from './navidrome/core';
import { getNavidromeUserCreds } from './navidrome-users';
import { loadStarState, repointSongId } from './song-repoint';
import { newTags, type TagPick } from './tag-fix';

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

export async function saveDownload(path: string, title: string, pick: Pick): Promise<{ id: string; path: string }> {
  const tags = Object.fromEntries(Object.entries(newTags(pick)).map(([k, v]) => [k, v[0] ?? '']));
  const before = await songBefore(path, title);
  const saved = await picard<{ id: string; path: string }>('/save', { path, tags });
  follow({ ...before, path: saved.path, artist: pick.artist, title: pick.title });
  return saved;
}

export async function undoDownload(id: string, moved: { path: string; artist: string; title: string }): Promise<{ path: string }> {
  const before = await songBefore(moved.path, moved.title);
  const back = await picard<{ path: string }>('/undo', { id });
  follow({ ...before, path: back.path, artist: moved.artist, title: moved.title });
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
    if (!oldId) return { oldId, fans: [] };
    const fans = await Promise.all((await db.select({ id: user.id }).from(user)).map(async ({ id }) => {
      const creds = await getNavidromeUserCreds(id);
      const stars = creds && (await loadStarState(creds).catch(() => null)); // one broken account must not stop everybody
      return stars?.starred.has(oldId) ? [id] : [];
    }));
    return { oldId, fans: fans.flat() };
  } catch (e) {
    console.error('[picard] looking the song up failed:', e);
    throw new PicardError("Navidrome didn't answer, so nothing was changed. Try again.");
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
function follow(move: Move): void {
  moves.push(move);
  running ??= (async () => {
    while (moves.length) {
      await wait(SETTLE_MS);
      const batch = moves;
      moves = [];
      await afterMoves(batch).catch((e) => console.error('[picard] following moved songs failed:', e));
    }
  })().finally(() => { running = null; });
}
const SETTLE_MS = 5_000;

/** Exported for the tests. */
export async function afterMoves(batch: Move[], pause = 3_000): Promise<void> {
  // A scan that is running may be past these folders already, so it has to end first.
  const idle = async () => {
    for (let i = 0; i < 200; i++) {
      if ((await subsonic('getScanStatus'))?.scanStatus?.scanning === false) return;
      await wait(pause);
    }
    throw new Error('Navidrome did not finish scanning');
  };
  await idle();
  await subsonic('startScan');
  await wait(pause);
  await idle();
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
