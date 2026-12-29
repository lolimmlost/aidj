/**
 * AudioMuse-AI client (server only): "sounds like" neighbours from AudioMuse's audio analysis of
 * the library (#314).
 *
 * Last.fm's track.getSimilar / artist.getSimilar now need a Last.fm Pro account (403, error 33,
 * December 2026), which left "Queue more like this" and the AI DJ with only genre tags to go on.
 * AudioMuse analyses every file in the library, so its neighbours are songs you own, keyed by
 * their Navidrome song id: no library search needed.
 *
 * Configured by env only (never sent to the browser):
 *   AUDIOMUSE_URL, AUDIOMUSE_USERNAME, AUDIOMUSE_PASSWORD
 * AudioMuse's API sits behind its web login: POST /auth (form fields user, password) sets a
 * session cookie, which is kept here and renewed when a call comes back 401 or redirects to /login.
 */

export interface SonicTrack {
  /** Navidrome song id */
  itemId: string;
  title: string;
  artist: string;
  /** embedding distance: smaller is closer (≈0.02–0.06 for good neighbours) */
  distance: number;
}

export interface SonicArtist {
  name: string;
}

const TIMEOUT_MS = 8000;

let cookie: string | null = null;
let loginInFlight: Promise<string | null> | null = null;

function settings() {
  const url = (process.env.AUDIOMUSE_URL || '').replace(/\/$/, '');
  const user = process.env.AUDIOMUSE_USERNAME || '';
  const password = process.env.AUDIOMUSE_PASSWORD || '';
  return url ? { url, user, password } : null;
}

export const isAudioMuseConfigured = () => settings() !== null;

/** For tests. */
export function resetAudioMuseSession() {
  cookie = null;
  loginInFlight = null;
}

async function login(fetchImpl: typeof fetch): Promise<string | null> {
  const s = settings();
  if (!s) return null;
  if (!s.user) return ''; // an instance without login
  const res = await fetchImpl(`${s.url}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ user: s.user, password: s.password }).toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const set = res.headers.get('set-cookie');
  if (!set) {
    console.warn(`⚠️ [AudioMuse] Login failed (HTTP ${res.status})`);
    return null;
  }
  // keep only name=value of each cookie
  return set
    .split(/,(?=\s*[A-Za-z0-9_-]+=)/)
    .map((c) => c.split(';')[0].trim())
    .join('; ');
}

async function session(fetchImpl: typeof fetch, renew = false): Promise<string | null> {
  if (cookie !== null && !renew) return cookie;
  loginInFlight ??= login(fetchImpl).finally(() => {
    loginInFlight = null;
  });
  cookie = await loginInFlight;
  return cookie;
}

/** Null when there is no AudioMuse, or it refuses the login. */
async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response | null> {
  const s = settings();
  if (!s) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const c = await session(fetchImpl, attempt > 0);
    if (c === null) return null;
    const res = await fetchImpl(`${s.url}${path}`, {
      ...init,
      headers: { ...init.headers, ...(c && { Cookie: c }) },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) continue; // session expired: log in again
    return res;
  }
  return null;
}

async function getJson(path: string, params: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const res = await call(`${path}?${new URLSearchParams(params)}`, {}, fetchImpl);
  if (!res || res.status === 404) return null; // a song or artist it hasn't analysed (yet)
  if (!res.ok) throw new Error(`AudioMuse ${path} HTTP ${res.status}`);
  return res.json();
}

const post = (path: string, body: unknown, fetchImpl: typeof fetch) =>
  call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, fetchImpl);

const UNFINISHED = new Set(['PENDING', 'STARTED', 'PROGRESS', 'QUEUED']);

/**
 * Has AudioMuse match moved songs to what it knows ("Align"), then analyse the songs that are new to it. Its other
 * work goes first: it takes one big task at a time, so this asks again for up to six hours.
 */
export async function refreshAudioMuse(pause = 60_000, fetchImpl: typeof fetch = fetch): Promise<'started' | 'busy' | 'off'> {
  if (!isAudioMuseConfigured()) return 'off';
  const wait = () => new Promise((r) => setTimeout(r, pause));
  const align = await post('/api/servers/align', {}, fetchImpl); // older versions don't have it, and the analysis finds the songs too
  const id = align?.status === 202 ? ((await align.json()) as { task_id?: string }).task_id : undefined;
  for (let i = 0; id && i < 60; i++) {
    await wait();
    const task = (await getJson(`/api/status/${encodeURIComponent(id)}`, {}, fetchImpl).catch(() => ({ state: 'PENDING' }))) as { state?: string } | null;
    if (!UNFINISHED.has(String(task?.state).toUpperCase())) break;
  }
  for (let i = 0; i < 360; i++) {
    const res = await post('/api/analysis/start', { num_recent_albums: 0 }, fetchImpl); // 0: every album. It skips what it knows.
    if (!res) throw new Error('AudioMuse refused the login');
    if (res.ok) return 'started';
    if (res.status !== 409) throw new Error(`AudioMuse did not start the analysis: HTTP ${res.status}`);
    await wait();
  }
  return 'busy';
}

const asList = (data: unknown): Record<string, unknown>[] => {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  const d = data as Record<string, unknown> | null;
  for (const k of ['results', 'similar_tracks', 'similar_artists', 'tracks', 'artists']) {
    if (d && Array.isArray(d[k])) return d[k] as Record<string, unknown>[];
  }
  return [];
};

/** Songs that sound like the seed. Pass the Navidrome id when known; title + artist otherwise. */
export async function getSonicNeighbours(
  seed: { id?: string; title: string; artist: string },
  n = 25,
  fetchImpl: typeof fetch = fetch,
): Promise<SonicTrack[]> {
  const params: Record<string, string> = { n: String(n), eliminate_duplicates: 'true' };
  if (seed.id) params.item_id = seed.id;
  else {
    params.title = seed.title;
    params.artist = seed.artist;
  }
  let data = await getJson('/api/similar_tracks', params, fetchImpl);
  // an id AudioMuse hasn't analysed (new file): try by name
  if (seed.id && asList(data).length === 0) {
    data = await getJson('/api/similar_tracks', { n: String(n), eliminate_duplicates: 'true', title: seed.title, artist: seed.artist }, fetchImpl);
  }
  return asList(data)
    .map((r) => ({
      itemId: String(r.item_id ?? r.id ?? ''),
      title: String(r.title ?? ''),
      artist: String(r.author ?? r.artist ?? ''),
      distance: Number(r.distance ?? 0.05),
    }))
    .filter((t) => t.itemId && t.itemId !== seed.id);
}

/** Artists that sound like the seed's artist. */
export async function getSonicArtists(artist: string, n = 12, fetchImpl: typeof fetch = fetch): Promise<SonicArtist[]> {
  const data = await getJson('/api/similar_artists', { artist, n: String(n) }, fetchImpl);
  return asList(data)
    .map((r) => ({ name: String(r.artist ?? r.name ?? '') }))
    .filter((a) => a.name && a.name.toLowerCase() !== artist.toLowerCase());
}

/**
 * Embedding distance → a 0–1 match score like Last.fm's: ≤0.02 is a near-twin (1.0), 0.08 and
 * beyond is a loose neighbour (0.3).
 */
export function sonicMatchScore(distance: number): number {
  const t = Math.min(1, Math.max(0, (distance - 0.02) / 0.06));
  return 1 - t * 0.7;
}

export interface AudioFeatures {
  /** AudioMuse tempo: quantized to its 16 kHz frame grid (±~3 BPM), fine for tempo bands */
  bpm?: number;
  /** "Dm", "F#", … (key + "m" for minor), the format getCamelotKey reads */
  key?: string;
  /** 0–1 */
  energy?: number;
}

/** AudioMuse key + scale ("D", "minor") → "Dm". */
export function toMusicalKey(key: unknown, scale: unknown): string | undefined {
  if (typeof key !== 'string' || !/^[A-G][#b]?$/.test(key)) return undefined;
  return String(scale).toLowerCase() === 'minor' ? `${key}m` : key;
}

/**
 * Tempo, key and energy for library songs (Navidrome ids), in one call per 50 ids. Songs AudioMuse
 * hasn't analysed are simply missing from the map.
 */
export async function getAudioFeatures(ids: string[], fetchImpl: typeof fetch = fetch): Promise<Map<string, AudioFeatures>> {
  const out = new Map<string, AudioFeatures>();
  const unique = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 50) {
    const data = (await getJson('/api/sync', { ids: unique.slice(i, i + 50).join(','), include_embeddings: 'false' }, fetchImpl)) as { tracks?: Record<string, unknown>[] } | null;
    for (const t of data?.tracks ?? []) {
      const id = String(t.id ?? t.item_id ?? '');
      if (!id) continue;
      const bpm = Number(t.tempo);
      const energy = Number(t.energy);
      out.set(id, {
        bpm: bpm > 0 ? Math.round(bpm * 10) / 10 : undefined,
        key: toMusicalKey(t.key, t.scale),
        energy: energy >= 0 && energy <= 1 ? energy : undefined,
      });
    }
  }
  return out;
}
