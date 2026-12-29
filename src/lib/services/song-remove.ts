/** Takes a deleted song out of everybody's likes and playlists. Plays stay: they happened. */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { likedSongsSync, playlistSongs, recommendationFeedback, userPlaylists } from '@/lib/db/schema';
import { unstarSong } from './navidrome';
import { getNavidromeUserCreds } from './navidrome-users';
import { mirrorRemoveSong } from './playlist-navidrome-mirror';

/** `fans` have it starred in Navidrome: the stars are what the likes are read from. */
export async function removeSongReferences(songId: string, fans: string[]): Promise<void> {
  const playlists = await db.transaction(async (tx) => {
    await tx.update(likedSongsSync).set({ isActive: 0 }).where(eq(likedSongsSync.songId, songId));
    // The rating stays by artist and title. With the id, the reconciliation would move it to another copy of the song.
    await tx.update(recommendationFeedback).set({ songId: null }).where(eq(recommendationFeedback.songId, songId));
    const rows = await tx.select({ id: userPlaylists.id, userId: userPlaylists.userId, navidromeId: userPlaylists.navidromeId }).from(playlistSongs)
      .innerJoin(userPlaylists, eq(playlistSongs.playlistId, userPlaylists.id)).where(eq(playlistSongs.songId, songId));
    const ids = [...new Set(rows.map((r) => r.id))];
    if (ids.length) {
      await tx.delete(playlistSongs).where(and(eq(playlistSongs.songId, songId), inArray(playlistSongs.playlistId, ids)));
      await tx.update(userPlaylists).set({
        songCount: sql`(select count(*) from ${playlistSongs} where ${playlistSongs.playlistId} = ${userPlaylists.id})`, updatedAt: new Date(),
      }).where(inArray(userPlaylists.id, ids));
    }
    return [...new Map(rows.map((r) => [r.id, r])).values()];
  });
  // Navidrome is best effort, as with every playlist change.
  for (const userId of fans) {
    const creds = await getNavidromeUserCreds(userId).catch(() => null);
    if (creds) await unstarSong(songId, creds).catch((e) => console.warn('[song-remove] unstar failed:', e));
  }
  for (const { userId, navidromeId } of playlists) {
    const creds = navidromeId ? await getNavidromeUserCreds(userId).catch(() => null) : null;
    if (navidromeId && creds) await mirrorRemoveSong(navidromeId, songId, creds); // only this song: the rest of the list may be newer there
  }
}
