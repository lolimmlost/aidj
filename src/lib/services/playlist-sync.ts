import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { userPlaylists } from '@/lib/db/schema/playlists.schema';
import { getPlaylists, getPlaylist, type NavidromePlaylist, type NavidromePlaylistWithSongs } from './navidrome';
import { getNavidromeUserCreds } from './navidrome-users';
import { DELETED_FROM_NAVIDROME_PREFIX, PREVIEW_PLAYLIST_PREFIX, stripDeletedMarker } from './playlist-deleted-marker';
import { ServiceError } from '../utils';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';
import { syncPlaylistRows } from './playlist-rows-db';
import type { PlaylistRowsPlan } from './playlist-rows';

/**
 * Sync result interface
 */
export interface SyncResult {
  added: number;
  updated: number;
  deleted: number;
  errors: string[];
}

/**
 * Sync user's Navidrome playlists with local database
 * @param userId - User ID to sync playlists for
 * @returns Sync result with counts of added, updated, and deleted playlists
 */
export async function syncNavidromePlaylists(userId: string): Promise<SyncResult> {
  const result: SyncResult = {
    added: 0,
    updated: 0,
    deleted: 0,
    errors: [],
  };

  try {
    // 1. Fetch all playlists from Navidrome using per-user creds if available
    const userCreds = await getNavidromeUserCreds(userId);
    // A smart playlist preview lives in the user's account for a moment: never import it
    const navidromePlaylists = (await getPlaylists(userCreds ?? undefined))
      .filter((p) => !p.name?.startsWith(PREVIEW_PLAYLIST_PREFIX));
    console.log(`🔄 Fetched ${navidromePlaylists.length} playlists from Navidrome for user ${userId}`);

    // 2. Fetch all local playlists that have a navidromeId (synced playlists)
    const localPlaylists = await db
      .select()
      .from(userPlaylists)
      .where(eq(userPlaylists.userId, userId));

    const localPlaylistsByNavidromeId = new Map(
      localPlaylists
        .filter(p => p.navidromeId)
        .map(p => [p.navidromeId!, p])
    );

    // Name-keyed index used as a fallback match. A local playlist can exist under
    // a name whose Navidrome id no longer matches — because the Navidrome playlist
    // was deleted+recreated (new id) or was previously soft-deleted here (its
    // navidromeId nulled by step 4 below). Inserting in that case would violate the
    // unique (user_id, name) constraint on every sync (#127), so we re-link instead.
    const localPlaylistsByName = new Map(localPlaylists.map(p => [p.name, p]));
    // Local rows already handled this run, so a name-match can't re-claim them.
    const claimedLocalIds = new Set<string>();

    // 3. Process each Navidrome playlist
    for (const navidromePlaylist of navidromePlaylists) {
      try {
        const localPlaylist = localPlaylistsByNavidromeId.get(navidromePlaylist.id);

        if (localPlaylist) {
          claimedLocalIds.add(localPlaylist.id);
          // Playlist exists locally - check if it needs updating. Count or
          // duration drift is only a hint: a retag can shift durations by a
          // second, so the rows decide whether the playlist really changed (#429).
          const nameChanged = localPlaylist.name !== navidromePlaylist.name;
          if (
            nameChanged ||
            localPlaylist.songCount !== navidromePlaylist.songCount ||
            localPlaylist.totalDuration !== navidromePlaylist.duration
          ) {
            const plan = await syncPlaylistSongs(localPlaylist.id, navidromePlaylist.id, userCreds ?? undefined);
            const changed = nameChanged || plan.contentChanged;

            await db
              .update(userPlaylists)
              .set({
                name: navidromePlaylist.name,
                songCount: navidromePlaylist.songCount,
                totalDuration: navidromePlaylist.duration,
                lastSynced: new Date(),
                ...(changed ? { updatedAt: new Date() } : {}),
              })
              .where(eq(userPlaylists.id, localPlaylist.id));

            if (changed) {
              result.updated++;
              console.log(`✅ Updated playlist "${navidromePlaylist.name}" (+${plan.added} −${plan.removed})`);
            }
          } else {
            // Just update lastSynced timestamp
            await db
              .update(userPlaylists)
              .set({
                lastSynced: new Date(),
              })
              .where(eq(userPlaylists.id, localPlaylist.id));
          }
        } else {
          // No match by Navidrome id. Fall back to a name match before inserting,
          // so a recreated/soft-deleted playlist re-links to its existing local row
          // instead of colliding on the unique (user_id, name) constraint (#127).
          const existingByName = localPlaylistsByName.get(navidromePlaylist.name);

          if (existingByName && !claimedLocalIds.has(existingByName.id)) {
            // Re-link: adopt the new Navidrome id, refresh metadata, and clear any
            // stale "[Deleted from Navidrome]" marker left by a prior soft delete.
            if (existingByName.navidromeId) {
              // Drop the stale id so step 4 doesn't then treat this row as deleted.
              localPlaylistsByNavidromeId.delete(existingByName.navidromeId);
            }
            const plan = await syncPlaylistSongs(existingByName.id, navidromePlaylist.id, userCreds ?? undefined);
            const description = stripDeletedMarker(existingByName.description);
            const changed = plan.contentChanged || description !== existingByName.description;
            await db
              .update(userPlaylists)
              .set({
                navidromeId: navidromePlaylist.id,
                name: navidromePlaylist.name,
                songCount: navidromePlaylist.songCount,
                totalDuration: navidromePlaylist.duration,
                description,
                lastSynced: new Date(),
                ...(changed ? { updatedAt: new Date() } : {}),
              })
              .where(eq(userPlaylists.id, existingByName.id));

            claimedLocalIds.add(existingByName.id);
            result.updated++;
            console.log(`🔗 Re-linked playlist "${navidromePlaylist.name}" to Navidrome id ${navidromePlaylist.id}`);
          } else {
            // Genuinely new playlist - add to local database
            const newPlaylistId = await addNavidromePlaylist(userId, navidromePlaylist);
            if (newPlaylistId) {
              await syncPlaylistSongs(newPlaylistId, navidromePlaylist.id, userCreds ?? undefined);
              result.added++;
              console.log(`➕ Added new playlist "${navidromePlaylist.name}"`);
            }
          }
        }

        // Remove from map to track deletions
        localPlaylistsByNavidromeId.delete(navidromePlaylist.id);
      } catch (error) {
        const errorMsg = `Failed to sync playlist ${navidromePlaylist.name}: ${error instanceof Error ? error.message : 'Unknown error'}`;
        result.errors.push(errorMsg);
        console.error(errorMsg);
      }
    }

    // 4. Handle deleted playlists (remaining in map)
    for (const [_navidromeId, localPlaylist] of localPlaylistsByNavidromeId) {
      try {
        // Mark as deleted but keep data (soft delete by removing navidromeId)
        await db
          .update(userPlaylists)
          .set({
            navidromeId: null,
            lastSynced: new Date(),
            description: `${DELETED_FROM_NAVIDROME_PREFIX} ${localPlaylist.description || ''}`,
            updatedAt: new Date(),
          })
          .where(eq(userPlaylists.id, localPlaylist.id));

        result.deleted++;
        console.log(`🗑️ Marked playlist "${localPlaylist.name}" as deleted from Navidrome`);
      } catch (error) {
        const errorMsg = `Failed to mark playlist ${localPlaylist.name} as deleted: ${error instanceof Error ? error.message : 'Unknown error'}`;
        result.errors.push(errorMsg);
        console.error(errorMsg);
      }
    }

    console.log(`🎉 Sync complete: ${result.added} added, ${result.updated} updated, ${result.deleted} deleted, ${result.errors.length} errors`);
    return result;
  } catch (error) {
    const errorMsg = `Playlist sync failed: ${error instanceof Error ? error.message : 'Unknown error'}`;
    console.error(errorMsg);
    throw new ServiceError('PLAYLIST_SYNC_ERROR', errorMsg);
  }
}

/**
 * Add a Navidrome playlist to local database
 */
async function addNavidromePlaylist(userId: string, navidromePlaylist: NavidromePlaylist): Promise<string | null> {
  try {
    const newPlaylist = await db
      .insert(userPlaylists)
      .values({
        userId,
        name: navidromePlaylist.name,
        navidromeId: navidromePlaylist.id,
        songCount: navidromePlaylist.songCount,
        totalDuration: navidromePlaylist.duration,
        lastSynced: new Date(),
      })
      .returning();

    return newPlaylist[0]?.id || null;
  } catch (error) {
    console.error(`Failed to add playlist ${navidromePlaylist.name}:`, error);
    return null;
  }
}

/**
 * Sync playlist songs from Navidrome to local database. Keeps each surviving
 * song's added_at and only rewrites rows that differ (#429).
 */
async function syncPlaylistSongs(
  localPlaylistId: string,
  navidromePlaylistId: string,
  creds?: import('./navidrome-users').SubsonicCreds,
): Promise<PlaylistRowsPlan> {
  try {
    const navidromePlaylist: NavidromePlaylistWithSongs = await getPlaylist(navidromePlaylistId, creds);
    const plan = await syncPlaylistRows(
      localPlaylistId,
      (navidromePlaylist.entry ?? []).map((song) => ({
        songId: song.id,
        songArtistTitle: formatArtistTitle(song.artist, song.title),
      })),
    );
    if (plan.needsWrite) {
      console.log(`🎵 Synced ${plan.rows.length} songs for playlist ${localPlaylistId} (+${plan.added} −${plan.removed})`);
    }
    return plan;
  } catch (error) {
    console.error(`Failed to sync songs for playlist ${localPlaylistId}:`, error);
    throw error;
  }
}

/**
 * Check if a playlist needs syncing (song count changed)
 */
export async function needsSync(localPlaylistId: string): Promise<boolean> {
  try {
    const playlist = await db
      .select()
      .from(userPlaylists)
      .where(eq(userPlaylists.id, localPlaylistId))
      .limit(1);

    if (!playlist[0] || !playlist[0].navidromeId) {
      return false; // Not a synced playlist
    }

    // Fetch current state from Navidrome using per-user creds if available
    const ownerCreds = await getNavidromeUserCreds(playlist[0].userId);
    const navidromePlaylists = await getPlaylists(ownerCreds ?? undefined);
    const navidromePlaylist = navidromePlaylists.find(p => p.id === playlist[0].navidromeId);

    if (!navidromePlaylist) {
      return true; // Playlist deleted in Navidrome
    }

    // Check if song count changed
    return playlist[0].songCount !== navidromePlaylist.songCount;
  } catch (error) {
    console.error(`Failed to check sync status for playlist ${localPlaylistId}:`, error);
    return false;
  }
}
