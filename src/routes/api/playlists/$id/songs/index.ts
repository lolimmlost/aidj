import { createFileRoute } from "@tanstack/react-router";
import { auth } from '../../../../../lib/auth/auth';
import { db } from '../../../../../lib/db';
import { userPlaylists, playlistSongs } from '../../../../../lib/db/schema/playlists.schema';
import { eq, and, max } from 'drizzle-orm';
import { z } from 'zod';
import { mirrorAddSong } from '../../../../../lib/services/playlist-navidrome-mirror';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';

// One song, or a batch ({ songs: [...] }, in order) such as "Save queue as playlist".
const SongSchema = z.object({
  songId: z.string().min(1),
  artistName: z.string().min(1),
  songTitle: z.string().min(1),
});
const AddSongsSchema = z.union([SongSchema, z.object({ songs: z.array(SongSchema).min(1).max(1000) })]);

export const Route = createFileRoute("/api/playlists/$id/songs/")({
  server: {
    handlers: {
  // POST /api/playlists/[id]/songs - Add song to playlist
  POST: async ({ request, params }) => {
    const session = await auth.api.getSession({
      headers: request.headers,
      query: {
        disableCookieCache: true,
      },
    });

    if (!session) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    try {
      const { id: playlistId } = params;
      // safeParse, not parse + instanceof: the server bundle can carry two copies of zod, and a
      // ZodError from the other copy fell through to the 500 below instead of answering 400.
      const parsed = AddSongsSchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) {
        return new Response(JSON.stringify({
          code: 'VALIDATION_ERROR',
          message: 'Invalid song data',
          errors: parsed.error.issues,
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const batch = 'songs' in parsed.data;
      const songs = batch ? (parsed.data as { songs: z.infer<typeof SongSchema>[] }).songs : [parsed.data as z.infer<typeof SongSchema>];

      // Verify playlist ownership
      const playlist = await db
        .select()
        .from(userPlaylists)
        .where(and(
          eq(userPlaylists.id, playlistId),
          eq(userPlaylists.userId, session.user.id)
        ))
        .limit(1)
        .then(rows => rows[0]);

      if (!playlist) {
        return new Response(JSON.stringify({
          error: 'Playlist not found',
          code: 'PLAYLIST_NOT_FOUND'
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      // Songs already in the playlist (and repeats within the batch) are skipped
      const existing = new Set(
        (await db.select({ songId: playlistSongs.songId }).from(playlistSongs).where(eq(playlistSongs.playlistId, playlistId)))
          .map((r) => r.songId),
      );
      if (!batch && existing.has(songs[0].songId)) {
        return new Response(JSON.stringify({
          error: 'Song already in playlist',
          code: 'DUPLICATE_SONG'
        }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      // Get max position
      const maxPositionResult = await db
        .select({ maxPosition: max(playlistSongs.position) })
        .from(playlistSongs)
        .where(eq(playlistSongs.playlistId, playlistId))
        .then(rows => rows[0]);

      let nextPosition = (maxPositionResult?.maxPosition ?? -1) + 1;
      const now = new Date();
      const added: (typeof playlistSongs.$inferInsert & { id: string; position: number })[] = [];
      for (const song of songs) {
        if (existing.has(song.songId)) continue;
        existing.add(song.songId);
        added.push({
          id: crypto.randomUUID(),
          playlistId,
          songId: song.songId,
          songArtistTitle: formatArtistTitle(song.artistName, song.songTitle),
          position: nextPosition++,
          addedAt: now,
        });
      }

      if (added.length) {
        await db.insert(playlistSongs).values(added);
        await db
          .update(userPlaylists)
          .set({ updatedAt: new Date() })
          .where(eq(userPlaylists.id, playlistId));

        // Mirror the adds to Navidrome (back-fills the playlist if it was still local-only), one at
        // a time so Navidrome keeps the same order. Fire-and-forget: the local add is the source of
        // truth. mirrorAddSong never throws; guard anyway.
        void (async () => {
          for (const song of added) await mirrorAddSong(playlistId, session.user.id, song.songId).catch(() => {});
        })();
      }

      return new Response(JSON.stringify({
        data: batch
          ? { success: true, added: added.length, skipped: songs.length - added.length }
          : { success: true, position: added[0].position, song: added[0] },
      }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (error: unknown) {
      console.error('Failed to add song to playlist:', error);

      const message = error instanceof Error ? error.message : 'Failed to add song to playlist';
      return new Response(JSON.stringify({
        code: 'SONG_ADD_ERROR',
        message
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  },
    },
  },
});
