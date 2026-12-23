/**
 * API endpoint to record song plays in listening history
 * Called when a song finishes or is scrobbled
 *
 * POST /api/listening-history/record
 *
 * Optional, for a client that keeps plays until it can send them (the iPhone app):
 * - playedAt: when the song started, ms since 1970. Without it the play counts as heard now. With
 *   it, sending the same play again (the answer got lost) changes nothing.
 * - scrobble: true counts the play in Navidrome too, once. The answer then has `scrobbled`; false
 *   means Navidrome didn't take it, so it still has to go to /api/navidrome/rest/scrobble.
 */
import { createFileRoute } from "@tanstack/react-router";
import { recordSongPlay } from '../../../lib/services/listening-history';
import { auth } from '../../../lib/auth/auth';
import { scrobbleSong } from '@/lib/services/navidrome';
import { ensureNavidromeUser } from '@/lib/services/navidrome-users';
import { canonicalNavidromeId } from '@/lib/utils/navidrome-id';

/** As the user themself, like the scrobble route: plays belong to their own Navidrome account. */
async function countInNavidrome(user: { id: string; name: string; email: string }, songId: string, playedAt: Date): Promise<boolean> {
  try {
    const creds = await ensureNavidromeUser(user.id, user.name, user.email);
    return await scrobbleSong(songId, true, playedAt, creds);
  } catch (error) {
    console.warn('Play recorded, but not counted in Navidrome:', error);
    return false;
  }
}

export const Route = createFileRoute("/api/listening-history/record")({
  server: {
    handlers: {
  POST: async ({ request }) => {
    try {
      // Get session from auth
      const session = await auth.api.getSession({
        headers: request.headers,
        query: { disableCookieCache: true },
      });

      if (!session?.user?.id) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const body = await request.json();

      // Validate required fields
      if (!body.songId || !body.artist || !body.title) {
        return new Response(
          JSON.stringify({ error: 'Missing required fields: songId, artist, title' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // Record the song play (convert durations to integers for database)
      const songId = canonicalNavidromeId(body.songId);
      const { isNew, playedAt } = await recordSongPlay(session.user.id, {
        songId,
        artist: body.artist,
        title: body.title,
        album: body.album || null,
        genre: body.genre || null,
        duration: body.duration ? Math.floor(body.duration) : undefined,
      }, body.playDuration ? Math.floor(body.playDuration) : undefined, body.userInitiatedSkip === true,
        typeof body.source === 'string' ? body.source : undefined,
        Number.isFinite(body.playedAt) ? body.playedAt : undefined);

      // One we already had was passed on to Navidrome the first time.
      const scrobbled = body.scrobble === true
        ? { scrobbled: !isNew || await countInNavidrome(session.user, songId, playedAt) }
        : {};

      return new Response(
        JSON.stringify({ success: true, message: 'Song play recorded', ...scrobbled }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    } catch (error) {
      console.error('Error recording song play:', error);
      return new Response(
        JSON.stringify({ error: error instanceof Error ? error.message : 'Internal server error' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }
  },
    },
  },
});
