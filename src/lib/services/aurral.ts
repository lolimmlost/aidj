/**
 * Aurral Integration Service
 *
 * Server-side only. Handles authentication, API communication, and caching
 * for the Aurral artist discovery service (MusicBrainz metadata enrichment).
 *
 * Key challenges addressed:
 * - MBID resolution is fuzzy (artist name → MusicBrainz ID). Failed lookups
 *   cached with short TTL to allow retries.
 * - Rate limiting: exponential backoff on 429s, respects MusicBrainz 1req/s.
 * - Navidrome ID ↔ artist name: cache supports both lookup paths.
 * - Token auth: cached with expiry, re-authenticates on 401.
 */

import { getConfigAsync } from '@/lib/config/config';
import { db } from '@/lib/db';
import { artistMetadataCache } from '@/lib/db/schema/artist-metadata.schema';
import { eq, or, and, gt, lt, desc } from 'drizzle-orm';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AurralArtistResponse {
  id: string; // MBID
  name: string;
  'sort-name'?: string;
  disambiguation?: string;
  type?: string; // Group, Person, Orchestra, etc.
  country?: string;
  'life-span'?: { begin: string | null; end: string | null; ended: boolean };
  tags?: { name: string; count: number }[];
  genres?: string[];
  'release-groups'?: AurralReleaseGroup[];
  relations?: { type: string; url: string }[];
  bio?: Record<string, unknown>;
  _lidarrData?: { id: number; monitored: boolean; statistics: Record<string, unknown> };
}

export interface AurralReleaseGroup {
  id: string;
  title: string;
  'first-release-date'?: string;
  'primary-type'?: string;
  'secondary-types'?: string[];
}

export interface AurralSimilarArtist {
  id: string;
  name: string;
  image?: string;
  match?: number;
}

export interface AurralRecommendation {
  id: string; // MBID
  name: string;
  type: string;
  sourceArtist: string;
  sourceType: 'library' | 'lastfm';
  tags: string[];
  score: number;
  image?: string;
}

export interface AurralDiscoveryResponse {
  recommendations: AurralRecommendation[];
  globalTop: { id: string; name: string; image?: string; type: string }[];
  basedOn: { name: string; id: string; source: string }[];
  topTags: string[];
  topGenres: string[];
  lastUpdated: string;
  isUpdating: boolean;
  stale: boolean;
  configured: boolean;
}

export interface AurralRecentArtist {
  id: number;
  artistName: string;
  mbid: string;
  foreignArtistId: string;
  monitored: boolean;
  addedAt?: string;
  added?: string;
  statistics?: { albumCount: number; trackCount?: number; sizeOnDisk?: number };
}

export interface EnrichedArtistMetadata {
  artistName: string;
  mbid: string | null;
  disambiguation: string | null;
  artistType: string | null;
  country: string | null;
  formedYear: string | null;
  ended: boolean;
  tags: { name: string; count: number }[];
  genres: string[];
  bio: Record<string, unknown> | null;
  relations: { type: string; url: string }[];
  similarArtists: { name: string; mbid: string; score: number; image?: string }[];
  releaseGroups: { id: string; title: string; firstReleaseDate?: string; primaryType?: string }[];
  coverImageUrl: string | null;
  lidarrId: string | null;
  lidarrMonitored: boolean;
  fetchedAt: Date;
}

// ─── Token Management ────────────────────────────────────────────────────────

interface TokenInfo {
  token: string;
  expiresAt: number;
}

let tokenInfo: TokenInfo | null = null;
let authInFlight: Promise<string> | null = null; // prevents concurrent auth races

const TOKEN_REFRESH_BUFFER = 5 * 60 * 1000; // 5 min before expiry
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const FAILED_LOOKUP_TTL_MS = 24 * 60 * 60 * 1000; // 1 day for failed MBID lookups
const AUTH_TIMEOUT_MS = 8_000;

/**
 * Aurral is configured but not answering (wedged, restarting, upstream timeouts).
 * Distinct from "Aurral answered: no such artist" — callers must NOT cache it as a miss
 * and the UI should say "try again in a minute", not "no results" (#336).
 */
export class AurralUnavailableError extends Error {
  constructor(message = 'Aurral is not responding', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AurralUnavailableError';
  }
}

// Short-lived health verdict so a wedged Aurral fails requests in ~3 s instead of
// 2 × 10 s search timeouts (Aurral wedges every week or two — see #336).
const HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_OK_TTL_MS = 60_000;
const HEALTH_FAIL_TTL_MS = 10_000;
let healthVerdict: { ok: boolean; at: number } | null = null;

async function probeHealth(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/health/live`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Throws AurralUnavailableError if Aurral's health endpoint doesn't answer (verdict cached briefly). */
export async function assertAurralResponsive(): Promise<void> {
  const aurral = await getAurralConfig();
  if (!aurral) throw new Error('Aurral not configured');
  const now = Date.now();
  const ttl = healthVerdict?.ok ? HEALTH_OK_TTL_MS : HEALTH_FAIL_TTL_MS;
  if (!healthVerdict || now - healthVerdict.at > ttl) {
    healthVerdict = { ok: await probeHealth(aurral.url), at: now };
  }
  if (!healthVerdict.ok) throw new AurralUnavailableError('Aurral health check failed');
}

/** Test hook: forget the cached health verdict and login token. */
export function resetAurralHealthCache(): void {
  healthVerdict = null;
  tokenInfo = null;
}

async function getAurralConfig() {
  const config = await getConfigAsync();
  if (!config.aurralUrl) {
    return null;
  }
  return {
    url: config.aurralUrl.replace(/\/$/, ''),
    username: config.aurralUsername,
    password: config.aurralPassword,
  };
}

/**
 * Authenticate with Aurral and cache the bearer token.
 * Uses a promise-based lock to prevent concurrent auth attempts.
 */
async function ensureAuthenticated(): Promise<string> {
  // Return cached token if still valid
  if (tokenInfo && Date.now() < tokenInfo.expiresAt - TOKEN_REFRESH_BUFFER) {
    return tokenInfo.token;
  }

  // If auth is already in flight, wait for it
  if (authInFlight) {
    return authInFlight;
  }

  authInFlight = (async () => {
    try {
      const aurral = await getAurralConfig();
      if (!aurral) throw new Error('Aurral not configured');

      let res: Response;
      try {
        res = await fetch(`${aurral.url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: aurral.username, password: aurral.password }),
          // A wedged Aurral accepts the connection and never answers; without this the
          // whole request (and every request queued behind authInFlight) hangs.
          signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
        });
      } catch (err) {
        healthVerdict = { ok: false, at: Date.now() };
        throw new AurralUnavailableError('Aurral login did not answer', { cause: err });
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Aurral auth failed: ${res.status} ${text}`);
      }

      const data = await res.json() as { token: string; expiresAt: string };
      tokenInfo = {
        token: data.token,
        expiresAt: new Date(data.expiresAt).getTime(),
      };
      return data.token;
    } finally {
      authInFlight = null;
    }
  })();

  return authInFlight;
}

// ─── HTTP Client ─────────────────────────────────────────────────────────────

const MAX_RETRIES = 2;
const BASE_DELAY = 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const RETRYABLE_CODES = [408, 429, 500, 502, 503, 504];

async function aurralFetch<T>(path: string, options?: RequestInit & { retries?: number; timeoutMs?: number }): Promise<T> {
  const aurral = await getAurralConfig();
  if (!aurral) throw new Error('Aurral not configured');

  const retries = options?.retries ?? MAX_RETRIES;
  const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const token = await ensureAuthenticated();

    // Per-attempt AbortController so a hung Aurral can't block indefinitely.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    let res: Response;
    try {
      res = await fetch(`${aurral.url}${path}`, {
        ...options,
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...options?.headers,
        },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort && attempt < retries) {
        // One quick retry on timeout; if still hung, surface the error.
        continue;
      }
      // Timed out, or refused/reset (e.g. mid-restart): the service is down, not this
      // request. Fail the next requests fast too.
      healthVerdict = { ok: false, at: Date.now() };
      throw new AurralUnavailableError(
        isAbort ? `Aurral request timed out after ${timeoutMs}ms: ${path}` : `Aurral unreachable: ${path}`,
        { cause: err },
      );
    }
    clearTimeout(timeoutId);

    // Re-auth on 401 (token expired)
    if (res.status === 401 && attempt < retries) {
      tokenInfo = null;
      continue;
    }

    if (!res.ok) {
      if (RETRYABLE_CODES.includes(res.status) && attempt < retries) {
        const delay = Math.min(BASE_DELAY * Math.pow(2, attempt), 10000);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      const text = await res.text().catch(() => '');
      throw new Error(`Aurral API error ${res.status}: ${text}`);
    }

    return await res.json() as T;
  }

  throw new Error(`Aurral API failed after ${retries} retries`);
}

// ─── Public API ──────────────────────────────────────────────────────────────

/** Check if Aurral is configured */
export async function isAurralConfigured(): Promise<boolean> {
  const config = await getAurralConfig();
  return config !== null;
}

/** Get Aurral health/status */
export async function getAurralHealth(): Promise<{ status: string; configured: boolean }> {
  const aurral = await getAurralConfig();
  if (!aurral) return { status: 'not_configured', configured: false };

  return { status: (await probeHealth(aurral.url)) ? 'ok' : 'unreachable', configured: true };
}

/** Fetch discovery recommendations */
export async function getDiscovery(): Promise<AurralDiscoveryResponse> {
  return aurralFetch<AurralDiscoveryResponse>('/api/discover/');
}

/** Fetch recently added library artists */
export async function getRecentArtists(): Promise<AurralRecentArtist[]> {
  return aurralFetch<AurralRecentArtist[]>('/api/library/recent');
}

/** Fetch recent missing releases */
export async function getRecentReleases(): Promise<unknown[]> {
  return aurralFetch<unknown[]>('/api/library/recent-releases');
}

/** Fetch full artist metadata by MBID */
export async function getArtistByMBID(mbid: string): Promise<AurralArtistResponse> {
  return aurralFetch<AurralArtistResponse>(`/api/artists/${encodeURIComponent(mbid)}`);
}

/** Search artists by name (returns MusicBrainz results) */
export async function searchArtists(query: string, limit = 5): Promise<{ artists: { id: string; name: string; 'sort-name'?: string; image?: string }[]; count: number }> {
  return aurralFetch(`/api/artists/search?query=${encodeURIComponent(query)}&limit=${limit}`);
}

/** Get similar artists for an MBID */
export async function getSimilarArtists(mbid: string, limit = 10): Promise<{ artists: AurralSimilarArtist[] }> {
  return aurralFetch(`/api/artists/${encodeURIComponent(mbid)}/similar?limit=${limit}`);
}

/** Get artist cover art */
export async function getArtistCover(mbid: string, artistName?: string): Promise<{ images: { image: string; front: boolean; types: string[] }[] }> {
  let path = `/api/artists/${encodeURIComponent(mbid)}/cover`;
  if (artistName) path += `?artistName=${encodeURIComponent(artistName)}`;
  return aurralFetch(path);
}

/** Fetch core artist info directly from MusicBrainz (type, country, life-span) */
async function fetchMusicBrainzCoreInfo(mbid: string): Promise<{
  type?: string;
  country?: string;
  'life-span'?: { begin: string | null; end: string | null; ended: boolean };
} | null> {
  try {
    const res = await fetch(
      `https://musicbrainz.org/ws/2/artist/${encodeURIComponent(mbid)}?fmt=json`,
      {
        headers: { 'User-Agent': 'AIDJ/1.0 (https://aidj.appahouse.com)' },
      }
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Adding artists goes through AIDJ's own Lidarr request flow (lidarr-request.ts), not
// Aurral: Aurral added them with nothing monitored, so nothing ever downloaded (#435).

/** Fetch Lidarr download queue via Aurral */
export async function getDownloads(): Promise<unknown[]> {
  return aurralFetch('/api/library/downloads');
}

// ─── Enriched Artist Metadata (with DB caching) ─────────────────────────────

/**
 * Get enriched artist metadata, using DB cache when available.
 *
 * Lookup order:
 * 1. Check DB cache by normalized name (or navidromeId if provided)
 * 2. If cached, return immediately (an expired row is refreshed in the background)
 * 3. Search Aurral for MBID resolution (fuzzy — may fail)
 * 4. Fetch full metadata + similar artists from Aurral
 * 5. Cache in DB and return
 *
 * Returns null if Aurral is not configured or if the artist can't be found.
 */
export async function getEnrichedArtist(
  artistName: string,
  navidromeId?: string,
): Promise<EnrichedArtistMetadata | null> {
  if (!(await isAurralConfigured())) return null;

  const normalized = artistName.toLowerCase().trim();

  // 1. Check DB cache. An expired row is still served straight away (stale-while-revalidate)
  //    and refreshed in the background: most of the cache is past its 7 days at any moment
  //    (the nightly warmer only covers 300 artists), and a live lookup takes 2–3 s, so every
  //    artist page used to sit half-empty waiting on it.
  try {
    const conditions = navidromeId
      ? or(
          eq(artistMetadataCache.artistNameNormalized, normalized),
          eq(artistMetadataCache.navidromeId, navidromeId),
        )
      : eq(artistMetadataCache.artistNameNormalized, normalized);

    const cached = await db.select()
      .from(artistMetadataCache)
      .where(conditions)
      .orderBy(desc(artistMetadataCache.fetchedAt))
      .limit(1)
      .then(rows => rows[0]);

    if (cached) {
      if (cached.expiresAt <= new Date()) refreshInBackground(artistName, navidromeId);
      return dbRowToEnriched(cached);
    }
  } catch (err) {
    console.warn('[AURRAL] DB cache lookup failed:', err);
  }

  return fetchAndCacheArtist(artistName, navidromeId);
}

const refreshing = new Set<string>();

/** Re-fetch an expired cache entry without making the caller wait. One refresh per artist at a time. */
function refreshInBackground(artistName: string, navidromeId?: string): void {
  const key = artistName.toLowerCase().trim();
  if (refreshing.has(key)) return;
  refreshing.add(key);
  void fetchAndCacheArtist(artistName, navidromeId)
    .catch((err) => console.warn(`[AURRAL] background refresh failed for "${artistName}":`, err instanceof Error ? err.message : err))
    .finally(() => refreshing.delete(key));
}

/** Live lookup through Aurral, then store the result (or a short-lived miss). */
async function fetchAndCacheArtist(
  artistName: string,
  navidromeId?: string,
): Promise<EnrichedArtistMetadata | null> {
  const normalized = artistName.toLowerCase().trim();
  const now = new Date();

  // 2. Resolve MBID via Aurral search. Fail fast if Aurral is wedged, and never cache a
  // failed *request* as "no such artist" — that hid real artists for 24 h after every
  // Aurral wedge (#336). Only an answered search with zero hits is a cacheable miss.
  await assertAurralResponsive();
  let mbid: string | null;
  try {
    const searchResult = await searchArtists(artistName, 1);
    mbid = searchResult.artists?.[0]?.id ?? null;
  } catch (err) {
    if (err instanceof AurralUnavailableError) throw err;
    throw new AurralUnavailableError(`Aurral artist search failed for "${artistName}"`, { cause: err });
  }

  if (!mbid) {
    // Cache the failed lookup with short TTL so we don't hammer the API
    try {
      await db.insert(artistMetadataCache).values({
        artistName,
        artistNameNormalized: normalized,
        navidromeId: navidromeId ?? null,
        fetchedAt: now,
        expiresAt: new Date(now.getTime() + FAILED_LOOKUP_TTL_MS),
        updatedAt: now,
      }).onConflictDoNothing();
    } catch { /* ignore */ }
    return null;
  }

  // 3. Fetch full metadata
  try {
    const [artist, similarResult, coverResult] = await Promise.allSettled([
      getArtistByMBID(mbid),
      getSimilarArtists(mbid, 15),
      getArtistCover(mbid, artistName),
    ]);

    const artistData = artist.status === 'fulfilled' ? artist.value : null;
    const similarData = similarResult.status === 'fulfilled' ? similarResult.value : null;
    const coverData = coverResult.status === 'fulfilled' ? coverResult.value : null;

    if (!artistData) {
      const reason = artist.status === 'rejected' ? artist.reason : undefined;
      // Down (timed out / unreachable) → say so. Otherwise Aurral answered with an error for
      // this one MBID: a per-artist miss (not cached), not an outage — don't show "restarting"
      // or stop cache warming over it.
      if (reason instanceof AurralUnavailableError) throw reason;
      console.warn(`[AURRAL] Failed to fetch metadata for MBID ${mbid}:`, reason);
      return null;
    }

    const coverImageUrl = coverData?.images?.find(i => i.front)?.image
      ?? coverData?.images?.[0]?.image
      ?? null;

    // Aurral may not return type/country/life-span — fill from MusicBrainz directly
    let artistType = artistData.type ?? null;
    let country = artistData.country ?? null;
    let formedYear = artistData['life-span']?.begin ?? null;
    let ended = artistData['life-span']?.ended ?? false;

    if (!artistType && !country && !formedYear && mbid) {
      const mbData = await fetchMusicBrainzCoreInfo(mbid);
      if (mbData) {
        artistType = mbData.type ?? artistType;
        country = mbData.country ?? country;
        formedYear = mbData['life-span']?.begin ?? formedYear;
        ended = mbData['life-span']?.ended ?? ended;
      }
    }

    const enriched: EnrichedArtistMetadata = {
      artistName: artistData.name,
      mbid: artistData.id,
      disambiguation: artistData.disambiguation ?? null,
      artistType,
      country,
      formedYear,
      ended,
      tags: artistData.tags ?? [],
      genres: artistData.genres ?? [],
      bio: artistData.bio ?? null,
      relations: artistData.relations ?? [],
      similarArtists: (similarData?.artists ?? []).map(a => ({
        name: a.name,
        mbid: a.id,
        score: a.match ?? 0,
        image: a.image,
      })),
      releaseGroups: (artistData['release-groups'] ?? []).map(rg => ({
        id: rg.id,
        title: rg.title,
        firstReleaseDate: rg['first-release-date'],
        primaryType: rg['primary-type'],
      })),
      coverImageUrl,
      lidarrId: artistData._lidarrData?.id?.toString() ?? null,
      lidarrMonitored: artistData._lidarrData?.monitored ?? false,
      fetchedAt: now,
    };

    // 4. Upsert to DB cache
    try {
      const expiresAt = new Date(now.getTime() + CACHE_TTL_MS);
      await db.insert(artistMetadataCache).values({
        artistName: enriched.artistName,
        artistNameNormalized: normalized,
        mbid: enriched.mbid,
        navidromeId: navidromeId ?? null,
        disambiguation: enriched.disambiguation,
        artistType: enriched.artistType,
        country: enriched.country,
        formedYear: enriched.formedYear,
        ended: enriched.ended,
        tags: enriched.tags,
        genres: enriched.genres,
        bio: enriched.bio,
        relations: enriched.relations,
        similarArtists: enriched.similarArtists,
        releaseGroups: enriched.releaseGroups,
        coverImageUrl: enriched.coverImageUrl,
        lidarrId: enriched.lidarrId,
        lidarrMonitored: enriched.lidarrMonitored,
        fetchedAt: now,
        expiresAt,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: artistMetadataCache.id,
        set: {
          mbid: enriched.mbid,
          disambiguation: enriched.disambiguation,
          artistType: enriched.artistType,
          country: enriched.country,
          formedYear: enriched.formedYear,
          ended: enriched.ended,
          tags: enriched.tags,
          genres: enriched.genres,
          bio: enriched.bio,
          relations: enriched.relations,
          similarArtists: enriched.similarArtists,
          releaseGroups: enriched.releaseGroups,
          coverImageUrl: enriched.coverImageUrl,
          lidarrId: enriched.lidarrId,
          lidarrMonitored: enriched.lidarrMonitored,
          fetchedAt: now,
          expiresAt,
          updatedAt: now,
        },
      });
      // Every refresh inserts a new row (the conflict target is the random id), so prune the
      // older copies for this name — the table had ~2.5 rows per artist.
      await db.delete(artistMetadataCache).where(and(
        eq(artistMetadataCache.artistNameNormalized, normalized),
        lt(artistMetadataCache.fetchedAt, now),
      ));
    } catch (err) {
      console.warn('[AURRAL] DB cache write failed:', err);
    }

    return enriched;
  } catch (err) {
    if (err instanceof AurralUnavailableError) throw err;
    console.error(`[AURRAL] Metadata enrichment failed for "${artistName}":`, err);
    return null;
  }
}

// ─── Cache-Only Lookups (for recommendation engine — zero API calls) ────────

/**
 * Get cached artist metadata by name. Returns null if not cached or expired.
 * Used by recommendation engine to avoid API calls in the hot path.
 */
export async function getCachedArtistMetadata(
  artistName: string,
  navidromeId?: string,
): Promise<EnrichedArtistMetadata | null> {
  const normalized = artistName.toLowerCase().trim();
  const now = new Date();

  try {
    const conditions = navidromeId
      ? or(
          eq(artistMetadataCache.artistNameNormalized, normalized),
          eq(artistMetadataCache.navidromeId, navidromeId),
        )
      : eq(artistMetadataCache.artistNameNormalized, normalized);

    const cached = await db.select()
      .from(artistMetadataCache)
      .where(and(conditions, gt(artistMetadataCache.expiresAt, now)))
      .limit(1)
      .then(rows => rows[0]);

    if (cached) {
      return dbRowToEnriched(cached);
    }
  } catch (err) {
    console.warn('[AURRAL] Cache-only lookup failed:', err);
  }

  return null;
}

/**
 * Get cached similar artist names for a given artist.
 * Returns empty array if not cached. No API calls.
 */
export async function getCachedSimilarArtistNames(
  artistName: string,
): Promise<{ name: string; score: number }[]> {
  const metadata = await getCachedArtistMetadata(artistName);
  if (!metadata?.similarArtists?.length) return [];

  return metadata.similarArtists
    .map(a => ({ name: a.name, score: a.score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Get cached genres and tags for an artist.
 * Returns empty arrays if not cached. No API calls.
 */
export async function getCachedArtistGenresAndTags(
  artistName: string,
): Promise<{ genres: string[]; tags: { name: string; count: number }[] }> {
  const metadata = await getCachedArtistMetadata(artistName);
  return {
    genres: metadata?.genres ?? [],
    tags: metadata?.tags ?? [],
  };
}

// ─── Cache Warming ──────────────────────────────────────────────────────────

/**
 * Warm the Aurral metadata cache for a list of artists.
 * Skips artists already cached (unexpired). Rate-limited to avoid hammering Aurral.
 * Designed to be called from background jobs, not in the request path.
 *
 * @returns Number of artists newly cached
 */
export async function warmArtistCache(
  artists: { name: string; navidromeId?: string }[],
  options?: { concurrency?: number; delayMs?: number; onProgress?: (done: number, total: number, artist: string) => void }
): Promise<{ cached: number; skipped: number; failed: number }> {
  if (!(await isAurralConfigured())) {
    return { cached: 0, skipped: artists.length, failed: 0 };
  }

  const { concurrency = 1, delayMs = 1500, onProgress } = options ?? {};
  let cached = 0;
  let skipped = 0;
  let failed = 0;

  let unavailable = false;

  // Process in batches to respect rate limits
  for (let i = 0; i < artists.length; i += concurrency) {
    if (unavailable) {
      // Aurral stopped answering: don't grind through the rest at one timeout each
      failed += artists.length - i;
      console.warn(`[AURRAL] Cache warming stopped early: Aurral unavailable (${artists.length - i} artists left)`);
      break;
    }
    const batch = artists.slice(i, i + concurrency);

    await Promise.all(batch.map(async (artist) => {
      try {
        // Check if already cached
        const existing = await getCachedArtistMetadata(artist.name, artist.navidromeId);
        if (existing) {
          skipped++;
          return;
        }

        // Fetch and cache live — getEnrichedArtist would hand back the expired row and refresh
        // it unawaited, skipping this loop's concurrency and rate limit.
        const result = await fetchAndCacheArtist(artist.name, artist.navidromeId);
        if (result) {
          cached++;
        } else {
          failed++;
        }
      } catch (err) {
        if (err instanceof AurralUnavailableError) unavailable = true;
        failed++;
      }
    }));

    onProgress?.(i + batch.length, artists.length, batch[0]?.name ?? '');

    // Rate limit delay between batches
    if (i + concurrency < artists.length) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  console.log(`[AURRAL] Cache warming complete: ${cached} cached, ${skipped} skipped (already cached), ${failed} failed out of ${artists.length}`);
  return { cached, skipped, failed };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function dbRowToEnriched(row: typeof artistMetadataCache.$inferSelect): EnrichedArtistMetadata {
  return {
    artistName: row.artistName,
    mbid: row.mbid ?? null,
    disambiguation: row.disambiguation ?? null,
    artistType: row.artistType ?? null,
    country: row.country ?? null,
    formedYear: row.formedYear ?? null,
    ended: row.ended ?? false,
    tags: (row.tags as { name: string; count: number }[]) ?? [],
    genres: (row.genres as string[]) ?? [],
    bio: (row.bio as Record<string, unknown>) ?? null,
    relations: (row.relations as { type: string; url: string }[]) ?? [],
    similarArtists: (row.similarArtists as { name: string; mbid: string; score: number; image?: string }[]) ?? [],
    releaseGroups: (row.releaseGroups as { id: string; title: string; firstReleaseDate?: string; primaryType?: string }[]) ?? [],
    coverImageUrl: row.coverImageUrl ?? null,
    lidarrId: row.lidarrId ?? null,
    lidarrMonitored: row.lidarrMonitored ?? false,
    fetchedAt: row.fetchedAt,
  };
}
