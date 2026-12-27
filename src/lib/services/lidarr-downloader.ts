/**
 * Lidarr downloader helper — shared by the /api/downloads/queue route and scripts.
 *
 * For each song: find the artist (add + monitor if missing), find the album that
 * contains the song, monitor that album, and trigger an AlbumSearch. When Lidarr
 * knows no album with the song (often a single), the song fails: better no album
 * than another one of the same artist. An artist added for nothing goes again.
 *
 * Monitoring rules:
 * - The artist must be monitored too, not just the album: Lidarr's wanted/missing
 *   list leaves out albums of unmonitored artists.
 * - Albums that were already monitored stay monitored. Only albums this run did not
 *   ask for and that weren't monitored before it (e.g. ones a RefreshArtist turned
 *   on) are unmonitored, so an artist's whole discography isn't pulled.
 * - Lidarr cannot monitor a single track; the song is only used to pick the album.
 *
 * In the current deployment Lidarr has no indexers or download clients: Soularr
 * polls wanted/missing and fetches from Soulseek, so the AlbumSearch is a no-op
 * there and a wanted album is what actually triggers the download.
 */

import { primaryArtist as getPrimaryArtist } from '../utils/primary-artist';
import { normalizeString, stringSimilarity, titleMatchSimilarity } from './song-matcher';

/** Below this it's somebody else: "Styro2000" isn't STYRO, "Camp Lo" isn't Camp Blu. */
const ARTIST_MIN_SCORE = 85;
/** How long to wait for Lidarr between two looks, and how often to look. */
export const timing = { pauseMs: 1500, looks: 40 };
const pause = () => new Promise((resolve) => setTimeout(resolve, timing.pauseMs));

// Helper function to queue songs to Lidarr
// This searches for the specific album containing the song, not the entire artist discography
export async function queueToLidarr(songs: { title: string; artist: string; album?: string }[]) {
  const result = {
    queued: 0,
    failed: 0,
    errors: [] as string[],
    failedSongs: [] as { title: string; artist: string; album?: string }[],
  };

  // Get Lidarr configuration from environment
  const lidarrUrl = process.env.LIDARR_URL;
  const lidarrApiKey = process.env.LIDARR_API_KEY;

  if (!lidarrUrl || !lidarrApiKey) {
    result.errors.push('Lidarr is not configured. Please set LIDARR_URL and LIDARR_API_KEY in your environment.');
    result.failed = songs.length;
    result.failedSongs = [...songs]; // All songs failed
    return result;
  }

  // Unmonitor any albums that have already finished downloading
  await unmonitorCompletedAlbums(lidarrUrl, lidarrApiKey);

  // Get root folder, quality profile, and metadata profile once
  let rootFolder = '/music';
  let qualityProfileId = 1;
  let metadataProfileId = 1;

  try {
    const [rootFolderResponse, qualityProfileResponse, metadataProfileResponse] = await Promise.all([
      fetch(`${lidarrUrl}/api/v1/rootfolder`, { headers: { 'X-Api-Key': lidarrApiKey } }),
      fetch(`${lidarrUrl}/api/v1/qualityprofile`, { headers: { 'X-Api-Key': lidarrApiKey } }),
      fetch(`${lidarrUrl}/api/v1/metadataprofile`, { headers: { 'X-Api-Key': lidarrApiKey } }),
    ]);

    if (rootFolderResponse.ok) {
      const rootFolders = await rootFolderResponse.json();
      rootFolder = rootFolders[0]?.path || '/music';
    }
    if (qualityProfileResponse.ok) {
      const qualityProfiles = await qualityProfileResponse.json();
      qualityProfileId = qualityProfiles[0]?.id || 1;
    }
    if (metadataProfileResponse.ok) {
      const metadataProfiles = await metadataProfileResponse.json();
      metadataProfileId = metadataProfiles[0]?.id || 1;
    }
  } catch {
    // Continue with defaults
  }

  // Per artist: album ids that must stay monitored — the ones already monitored
  // when this run first saw the artist, plus every album this run monitored.
  const keepMonitored = new Map<number, Set<number>>();
  // Artists this run added, and those it got an album of; the rest of them go again.
  const added = new Map<number, string>();
  const useful = new Set<number>();
  const refreshed = new Set<number>();

  for (const song of songs) {
    try {
      console.log(`[Lidarr Queue] Processing: ${song.artist} - ${song.title}${song.album ? ` (Album: ${song.album})` : ''}`);

      // Step 1: Extract primary artist (handle collaborations like "Artist1, Artist2" or "Artist1;Artist2")
      const primaryArtist = getPrimaryArtist(song.artist);
      if (primaryArtist !== song.artist) {
        console.log(`[Lidarr Queue] Primary artist: ${primaryArtist} (from "${song.artist}")`);
      }

      // Search for the artist using artist lookup
      const artistSearchQuery = encodeURIComponent(primaryArtist);

      const artistSearchResponse = await fetch(
        `${lidarrUrl}/api/v1/artist/lookup?term=${artistSearchQuery}`,
        {
          headers: { 'X-Api-Key': lidarrApiKey },
        }
      );

      if (!artistSearchResponse.ok) {
        throw new Error(`Lidarr artist search failed: ${artistSearchResponse.statusText}`);
      }

      const artists = await artistSearchResponse.json();
      console.log(`[Lidarr Queue] Found ${artists.length} artist matches for "${primaryArtist}"`);

      if (artists.length === 0) {
        result.errors.push(`Artist not found: ${song.artist}`);
        result.failed++;
        result.failedSongs.push(song);
        continue;
      }

      // Find best artist match using fuzzy string similarity
      const scoredArtists = artists.map((artist: { artistName: string }) => {
        // Shared Unicode-aware normalizer, so non-Latin names don't all become "" (#263)
        const a = normalizeString(artist.artistName).replace(/^the /, '');
        const b = normalizeString(primaryArtist).replace(/^the /, '');
        // Empty check before equality: two names that normalize to nothing aren't a match
        if (a.length === 0 || b.length === 0) return { artist, score: 0 };
        if (a === b) return { artist, score: 100 };
        // Levenshtein-based similarity
        const maxLen = Math.max(a.length, b.length);
        const matrix: number[][] = [];
        for (let i = 0; i <= b.length; i++) { matrix[i] = [i]; }
        for (let j = 0; j <= a.length; j++) { matrix[0][j] = j; }
        for (let i = 1; i <= b.length; i++) {
          for (let j = 1; j <= a.length; j++) {
            matrix[i][j] = b[i-1] === a[j-1]
              ? matrix[i-1][j-1]
              : Math.min(matrix[i-1][j-1]+1, matrix[i][j-1]+1, matrix[i-1][j]+1);
          }
        }
        return { artist, score: Math.round((1 - matrix[b.length][a.length] / maxLen) * 100) };
      });
      scoredArtists.sort((a: { score: number }, b: { score: number }) => b.score - a.score);

      // Log top 3 matches for debugging
      console.log(`[Lidarr Queue] Top artist matches for "${primaryArtist}":`);
      scoredArtists.slice(0, 3).forEach((s: { artist: { artistName: string }, score: number }, i: number) => {
        console.log(`  ${i + 1}. "${s.artist.artistName}" (score: ${s.score})`);
      });

      const targetArtist = scoredArtists[0].artist;
      if (scoredArtists[0].score < ARTIST_MIN_SCORE) {
        result.errors.push(`Artist not found: ${song.artist} (closest: ${targetArtist.artistName})`);
        result.failed++;
        result.failedSongs.push(song);
        continue;
      }
      console.log(`[Lidarr Queue] Using artist: ${targetArtist.artistName} (ID: ${targetArtist.foreignArtistId})`);

      // Step 2: We'll skip album lookup from MusicBrainz since it often returns 0 results
      // Instead, we'll add the artist to the library and then search their albums locally

      // Step 3: Check if the artist is already in the library
      const artistId = targetArtist.foreignArtistId;
      let libraryArtistId: number | null = null;

      console.log(`[Lidarr Queue] Checking if artist ${targetArtist.artistName} is in library...`);
      const libraryArtistsResponse = await fetch(
        `${lidarrUrl}/api/v1/artist`,
        {
          headers: { 'X-Api-Key': lidarrApiKey },
        }
      );

      if (libraryArtistsResponse.ok) {
        const libraryArtists = await libraryArtistsResponse.json();
        const existingArtist = libraryArtists.find(
          (a: { foreignArtistId: string }) => a.foreignArtistId === artistId
        );
        if (existingArtist) {
          libraryArtistId = existingArtist.id;
          console.log(`[Lidarr Queue] Artist already in library (ID: ${libraryArtistId})`);

          // Ensure artist is monitored (required for Slskd to pick it up)
          // Also force monitorNewItems to 'none' so RefreshArtist doesn't
          // auto-monitor all discovered albums
          if (!existingArtist.monitored || existingArtist.monitorNewItems !== 'none') {
            console.log(`[Lidarr Queue] Updating artist ${existingArtist.artistName}: monitored=true, monitorNewItems=none`);
            await fetch(`${lidarrUrl}/api/v1/artist/${libraryArtistId}`, {
              method: 'PUT',
              headers: {
                'X-Api-Key': lidarrApiKey,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                ...existingArtist,
                monitored: true,
                monitorNewItems: 'none',
              }),
            });
          }
        }
      }

      // Step 4: If artist not in library, add them with monitor: 'none'
      if (!libraryArtistId) {
        console.log(`[Lidarr Queue] Adding artist ${targetArtist.artistName} to library...`);
        const addArtistResponse = await fetch(`${lidarrUrl}/api/v1/artist`, {
          method: 'POST',
          headers: {
            'X-Api-Key': lidarrApiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ...targetArtist,
            rootFolderPath: rootFolder,
            qualityProfileId,
            metadataProfileId,
            monitored: true,
            monitorNewItems: 'none', // Don't auto-monitor new albums
            addOptions: {
              monitor: 'none', // Don't monitor any albums by default
              searchForMissingAlbums: false, // Don't search for all albums
            },
          }),
        });

        if (addArtistResponse.ok) {
          const addedArtist = await addArtistResponse.json();
          libraryArtistId = addedArtist.id;

          if (libraryArtistId) {
            added.set(libraryArtistId, targetArtist.artistName);
            // Lidarr goes on adding after its answer: albums and their songs come one by one, and with
            // addOptions.monitor='none' it turns the artist and all of them off at the end.
            await untilRefreshed(lidarrUrl, lidarrApiKey, libraryArtistId);
            refreshed.add(libraryArtistId);
            const now = await fetch(`${lidarrUrl}/api/v1/artist/${libraryArtistId}`, { headers: { 'X-Api-Key': lidarrApiKey } });
            const artist = now.ok ? await now.json() : addedArtist;
            if (!artist.monitored) {
              await fetch(`${lidarrUrl}/api/v1/artist/${libraryArtistId}`, {
                method: 'PUT',
                headers: { 'X-Api-Key': lidarrApiKey, 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...artist, monitored: true }),
              });
            }
          }
        } else {
          // Artist might already exist (race condition), try to get them
          const retryResponse = await fetch(`${lidarrUrl}/api/v1/artist`, {
            headers: { 'X-Api-Key': lidarrApiKey },
          });
          if (retryResponse.ok) {
            const allArtists = await retryResponse.json();
            const found = allArtists.find(
              (a: { foreignArtistId: string }) => a.foreignArtistId === artistId
            );
            if (found) {
              libraryArtistId = found.id;
            }
          }
        }
      }

      if (!libraryArtistId) {
        result.errors.push(`Failed to add artist for: ${song.artist} - ${song.title}`);
        result.failed++;
        result.failedSongs.push(song);
        continue;
      }

      // Step 5: the artist's album that has this song
      const artistKey = libraryArtistId;
      const look = async () => {
        const [albums, tracks] = await Promise.all(
          ['album', 'track'].map(async (what) => {
            const r = await fetch(`${lidarrUrl}/api/v1/${what}?artistId=${artistKey}`, { headers: { 'X-Api-Key': lidarrApiKey } });
            return r.ok ? await r.json() : [];
          })
        );
        if (!keepMonitored.has(artistKey)) {
          keepMonitored.set(artistKey, new Set(albums.filter((a: LidarrAlbum) => a.monitored).map((a: LidarrAlbum) => a.id)));
        }
        return pickAlbum(albums as LidarrAlbum[], tracks as LidarrTrack[], song);
      };
      let album = await look();
      if (!album && !refreshed.has(artistKey)) {
        // Its list may be old: ask MusicBrainz again, once per artist
        console.log(`[Lidarr Queue] Refreshing artist to fetch album metadata...`);
        refreshed.add(artistKey);
        await fetch(`${lidarrUrl}/api/v1/command`, {
          method: 'POST',
          headers: { 'X-Api-Key': lidarrApiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'RefreshArtist', artistId: artistKey }),
        });
        await pause();
        await untilRefreshed(lidarrUrl, lidarrApiKey, artistKey);
        album = await look();
      }
      if (!album) {
        console.log(`[Lidarr Queue] No album with "${song.title}" by ${song.artist}`);
        result.errors.push(`No album with this song in Lidarr: ${song.artist} - ${song.title}`);
        result.failed++;
        result.failedSongs.push(song);
        continue;
      }

      // Monitored is what gets it downloaded (Slskd/Soularr)
      await monitor(lidarrUrl, lidarrApiKey, artistKey, album);
      useful.add(artistKey);

      // Unmonitor albums nobody asked for (keeps previously monitored + this run's)
      await unmonitorOtherAlbums(lidarrUrl, lidarrApiKey, artistKey, album.id, keepMonitored);

      // Trigger album search
      await fetch(`${lidarrUrl}/api/v1/command`, {
        method: 'POST',
        headers: { 'X-Api-Key': lidarrApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'AlbumSearch', albumIds: [album.id] }),
      });

      console.log(`[Lidarr Queue] ✅ Successfully queued: ${song.artist} - ${song.title} (Album: ${album.title})`);
      result.queued++;
    } catch (error) {
      result.errors.push(`Error processing ${song.artist} - ${song.title}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      result.failed++;
      result.failedSongs.push(song);
    }
  }

  // Artists that came for nothing: Lidarr didn't have them before, and there are no files of theirs.
  for (const [id, name] of added) {
    if (useful.has(id)) continue;
    const r = await fetch(`${lidarrUrl}/api/v1/artist/${id}?deleteFiles=false`, { method: 'DELETE', headers: { 'X-Api-Key': lidarrApiKey } }).catch(() => null);
    console.log(`[Lidarr Queue] ${name} was added without an album to get: ${r?.ok ? 'removed again' : "couldn't be removed"}`);
  }

  return result;
}

interface LidarrAlbum {
  id: number;
  title: string;
  monitored: boolean;
}
interface LidarrTrack {
  albumId: number;
  title: string;
}

/** Waits until Lidarr has everything about an artist. */
async function untilRefreshed(lidarrUrl: string, lidarrApiKey: string, artistId: number) {
  for (let i = 0; i < timing.looks; i++) {
    const r = await fetch(`${lidarrUrl}/api/v1/command`, { headers: { 'X-Api-Key': lidarrApiKey } }).catch(() => null);
    const commands: { name: string; status: string; body?: { artistId?: number; artistIds?: number[] } }[] = r?.ok ? await r.json() : [];
    const isBusy = commands.some((c) => {
      if (c.name !== 'RefreshArtist' || (c.status !== 'queued' && c.status !== 'started')) return false;
      const ids = [c.body?.artistId, ...(c.body?.artistIds ?? [])].filter(Boolean);
      return !ids.length || ids.includes(artistId);
    });
    if (!isBusy) return;
    await pause();
  }
}

/** Turns an album on, and looks whether it stayed on. */
async function monitor(lidarrUrl: string, lidarrApiKey: string, artistId: number, album: LidarrAlbum) {
  for (let i = 0; i < 3; i++) {
    await fetch(`${lidarrUrl}/api/v1/album/${album.id}`, {
      method: 'PUT',
      headers: { 'X-Api-Key': lidarrApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...album, monitored: true }),
    });
    const r = await fetch(`${lidarrUrl}/api/v1/album?artistId=${artistId}`, { headers: { 'X-Api-Key': lidarrApiKey } });
    if (!r.ok || (await r.json()).find((a: LidarrAlbum) => a.id === album.id)?.monitored !== false) return;
    await pause();
  }
  throw new Error(`Lidarr keeps turning "${album.title}" off`);
}

// Unmonitor albums that are fully downloaded (100% tracks) so Lidarr stops searching
async function unmonitorCompletedAlbums(lidarrUrl: string, lidarrApiKey: string) {
  try {
    const response = await fetch(
      `${lidarrUrl}/api/v1/album`,
      { headers: { 'X-Api-Key': lidarrApiKey } }
    );
    if (!response.ok) return;

    const albums = await response.json();
    const completed = albums.filter(
      (a: { monitored: boolean; statistics?: { percentOfTracks: number } }) =>
        a.monitored && a.statistics && a.statistics.percentOfTracks >= 100
    );

    for (const album of completed) {
      await fetch(`${lidarrUrl}/api/v1/album/${album.id}`, {
        method: 'PUT',
        headers: { 'X-Api-Key': lidarrApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...album, monitored: false }),
      });
    }

    if (completed.length > 0) {
      console.log(`[Lidarr Queue] Unmonitored ${completed.length} completed albums`);
    }
  } catch (error) {
    console.error('[Lidarr Queue] Error unmonitoring completed albums:', error);
  }
}

// Unmonitor an artist's albums that nobody asked for. Keeps the target, every
// album this run already monitored, and every album that was monitored before the
// run touched the artist. Without a snapshot of the latter, unmonitors nothing.
export async function unmonitorOtherAlbums(
  lidarrUrl: string,
  lidarrApiKey: string,
  artistId: number,
  targetAlbumId: number,
  keepMonitored: Map<number, Set<number>>
) {
  const keep = keepMonitored.get(artistId);
  if (!keep) {
    console.log(`[Lidarr Queue] No monitored-album snapshot for artist ${artistId}; leaving other albums alone`);
    return;
  }
  keep.add(targetAlbumId);
  try {
    const response = await fetch(
      `${lidarrUrl}/api/v1/album?artistId=${artistId}`,
      { headers: { 'X-Api-Key': lidarrApiKey } }
    );
    if (!response.ok) return;

    const albums = await response.json();
    const toUnmonitor = albums.filter(
      (a: { id: number; monitored: boolean }) => a.monitored && !keep.has(a.id)
    );

    for (const album of toUnmonitor) {
      await fetch(`${lidarrUrl}/api/v1/album/${album.id}`, {
        method: 'PUT',
        headers: { 'X-Api-Key': lidarrApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...album, monitored: false }),
      });
    }

    console.log(`[Lidarr Queue] Unmonitor check: ${albums.length} albums, ${toUnmonitor.length} unmonitored for artist ${artistId}`);
  } catch (error) {
    console.error('[Lidarr Queue] Error unmonitoring other albums:', error);
  }
}

/** 100: the same name; 90: the same but for something in brackets; 80: nearly; 0: another one. */
function sameName(a: string, b: string): number {
  const x = normalizeString(a);
  const y = normalizeString(b);
  if (!x || !y) return 0;
  if (x === y) return 100;
  const bare = (s: string) => normalizeString(s.replace(/\s*[([][^)\]]*[)\]]/g, ' '));
  if (bare(a) && bare(a) === bare(b)) return 90;
  return stringSimilarity(x, y) >= 0.9 ? 80 : 0;
}

/**
 * The album to get for a song: one that has it, or has the name the playlist gives (a single often has its song's).
 * The right artist alone isn't enough: Lidarr knows few singles, and "Rain" by FISHER used to bring "True North",
 * which doesn't have it.
 */
export function pickAlbum<A extends { id: number; title: string }>(
  albums: A[],
  tracks: LidarrTrack[],
  song: { title: string; album?: string }
): A | null {
  const has = new Set(tracks.filter((t) => titleMatchSimilarity(t.title, song.title) >= 0.95).map((t) => t.albumId));
  const scored = albums
    .map((album) => {
      const name = Math.max(song.album ? sameName(album.title, song.album) : 0, sameName(album.title, song.title));
      const isCollection = /greatest hits|best of|compilation/i.test(album.title);
      return { album, fits: has.has(album.id) || name > 0, score: (has.has(album.id) ? 100 : 0) + name - (isCollection ? 20 : 0) };
    })
    .filter((x) => x.fits)
    .sort((x, y) => y.score - x.score);
  scored.slice(0, 3).forEach((x) => console.log(`[Lidarr Queue]   "${x.album.title}" (${has.has(x.album.id) ? 'has the song' : 'has the name'}, ${x.score})`));
  return scored[0]?.album ?? null;
}
