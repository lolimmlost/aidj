import { createFileRoute } from "@tanstack/react-router";
import { auth } from '../../../../lib/auth/auth';
import { db } from '../../../../lib/db';
import { userPlaylists, playlistSongs } from '../../../../lib/db/schema/playlists.schema';
import { and, eq } from 'drizzle-orm';
import {
  createSmartPlaylist,
  listSmartPlaylists,
  getSmartPlaylistSongs,
  type SmartPlaylistRules,
} from '../../../../lib/services/navidrome-smart-playlists';
import { navidromeOwner } from '../../../../lib/services/navidrome-users';
import { z } from 'zod';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';

// Recursive type for rule conditions (any is required for recursive Zod schema)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const RuleConditionSchema: z.ZodType<any> = z.lazy(() =>
  z.union([
    z.record(z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.tuple([z.number(), z.number()])]))),
    z.object({ all: z.array(RuleConditionSchema) }),
    z.object({ any: z.array(RuleConditionSchema) }),
  ])
);

// Zod schema for smart playlist validation
const SmartPlaylistSchema = z.object({
  name: z.string().min(1).max(100),
  rules: z.object({
    name: z.string().optional(),
    comment: z.string().optional(),
    all: z.array(RuleConditionSchema).optional(),
    any: z.array(RuleConditionSchema).optional(),
    sort: z.string().optional(),
    order: z.enum(['asc', 'desc']).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  }),
});

export const Route = createFileRoute("/api/playlists/smart/")({
  server: {
    handlers: {
  // POST /api/playlists/smart - Create smart playlist via Navidrome native API
  POST: async ({ request }) => {
    const session = await auth.api.getSession({
      headers: request.headers,
      query: { disableCookieCache: true },
    });

    if (!session) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    try {
      const body = await request.json();
      const validatedData = SmartPlaylistSchema.parse(body);

      // Check for duplicate playlist name in local DB
      const existingPlaylist = await db
        .select()
        .from(userPlaylists)
        .where(
          and(
            eq(userPlaylists.userId, session.user.id),
            eq(userPlaylists.name, validatedData.name),
          ),
        )
        .limit(1)
        .then(rows => rows[0]);

      if (existingPlaylist) {
        console.log(`⚠️ Duplicate playlist name: "${validatedData.name}"`);
        return new Response(JSON.stringify({
          message: `A playlist named "${validatedData.name}" already exists. Choose a different name.`,
          code: 'DUPLICATE_PLAYLIST_NAME'
        }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      console.log('🎵 Creating smart playlist via Navidrome:', validatedData.name);

      // Create in Navidrome — server-side rule evaluation, as the user: Navidrome
      // evaluates loved / play count / rating rules for the playlist's owner.
      const owner = await navidromeOwner(session.user);
      const ndPlaylist = await createSmartPlaylist(
        validatedData.name,
        validatedData.rules as SmartPlaylistRules,
        false,
        owner,
      );

      console.log(`✅ Smart playlist "${validatedData.name}" created in Navidrome (id: ${ndPlaylist.id}, ${ndPlaylist.songCount} songs)`);

      // Fetch the actual songs from Navidrome
      const songs = await getSmartPlaylistSongs(ndPlaylist.id, 0, validatedData.rules.limit || 500, owner);

      // Save to local DB so it appears in the playlist list
      const localPlaylist = {
        id: crypto.randomUUID(),
        userId: session.user.id,
        name: validatedData.name,
        description: validatedData.rules.comment || `Smart playlist: ${validatedData.rules.sort || 'custom rules'}`,
        navidromeId: ndPlaylist.id,
        lastSynced: new Date(),
        songCount: songs.length,
        totalDuration: ndPlaylist.duration || 0,
        smartPlaylistCriteria: validatedData.rules,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await db.insert(userPlaylists).values(localPlaylist);

      // Also save the songs to local DB for offline access
      if (songs.length > 0) {
        const songsToAdd = songs.map((song, index) => ({
          id: crypto.randomUUID(),
          playlistId: localPlaylist.id,
          songId: song.id,
          songArtistTitle: formatArtistTitle(song.artist, song.name || song.title),
          position: index,
          addedAt: new Date(),
        }));

        await db.insert(playlistSongs).values(songsToAdd);
      }

      console.log(`✅ Saved to local DB: "${localPlaylist.name}" with ${songs.length} songs`);

      return new Response(JSON.stringify({
        data: {
          id: localPlaylist.id,
          navidromeId: ndPlaylist.id,
          name: ndPlaylist.name,
          songCount: songs.length,
          duration: ndPlaylist.duration,
          songs,
          isSmartPlaylist: true,
        }
      }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (error: unknown) {
      console.error('Failed to create smart playlist:', error);

      if (error instanceof z.ZodError) {
        return new Response(JSON.stringify({
          code: 'VALIDATION_ERROR',
          message: 'Invalid smart playlist data',
          errors: error.issues,
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const message = error instanceof Error ? error.message : 'Failed to create smart playlist';
      return new Response(JSON.stringify({
        code: 'SMART_PLAYLIST_CREATE_ERROR',
        message
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  },

  // GET /api/playlists/smart - List all smart playlists
  GET: async ({ request }) => {
    const session = await auth.api.getSession({
      headers: request.headers,
      query: { disableCookieCache: true },
    });

    if (!session) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    try {
      const playlists = await listSmartPlaylists();
      return new Response(JSON.stringify({ data: playlists }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to list smart playlists';
      return new Response(JSON.stringify({ code: 'LIST_ERROR', message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  },
    },
  },
});
