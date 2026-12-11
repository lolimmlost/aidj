// API endpoint for AI DJ recommendations
// Story 3.9: AI DJ Toggle Mode
// Phase 3: Updated to use unified recommendations service (Last.fm-based)
// Phase 4: Added queue context for smarter fallback recommendations
// Phase 3.3: Added skip-based scoring integration

import { createFileRoute } from "@tanstack/react-router";
import { getRecommendations } from '@/lib/services/recommendations';
import { getProfileBasedRecommendations, hasProfileData } from '@/lib/services/profile-recommendations';
import { getSongsByIds } from '@/lib/services/navidrome';
import type { Song } from '@/lib/types/song';
import { auth } from '@/lib/auth/auth';
import { db } from '@/lib/db';
import { userPreferences, listeningHistory } from '@/lib/db/schema';
import { eq, and, gte } from 'drizzle-orm';

// Types for queue context
export interface QueueContext {
  genres: string[];    // Most common genres in queue (sorted by frequency)
  artists: string[];   // Most common artists in queue
  avgDuration?: number; // Average song duration
}

/**
 * Extract context from the current queue to inform fallback recommendations
 * Looks up song metadata server-side since client songs may not have genre info
 *
 * Phase 1.3 Improvements:
 * - Increased sample size from 25 to 50 songs
 * - Added recency weighting (recent songs count more)
 * - Better genre extraction with normalization
 */
async function extractQueueContext(recentQueue?: Song[], fullPlaylist?: Song[]): Promise<QueueContext> {
  // Combine recent queue (prioritized) with full playlist for analysis
  // Phase 1.3: Increased from 20 to 50 for better genre distribution
  const clientSongs = [
    ...(recentQueue || []),
    ...(fullPlaylist?.slice(0, 50) || []), // Increased sample size
  ];

  if (clientSongs.length === 0) {
    return { genres: [], artists: [] };
  }

  // Get song IDs to look up full metadata server-side
  const songIds = clientSongs.map(s => s.id).filter(Boolean);

  // Try to get full song metadata from Navidrome (includes genre)
  let songsWithMetadata: Song[] = clientSongs;
  if (songIds.length > 0) {
    try {
      // Phase 1.3: Increased from 25 to 50 songs
      const serverSongs = await getSongsByIds(songIds.slice(0, 50));
      if (serverSongs.length > 0) {
        songsWithMetadata = serverSongs;
        console.log(`📊 AI DJ: Fetched ${serverSongs.length} songs with full metadata`);
      }
    } catch (error) {
      console.warn('⚠️ AI DJ: Could not fetch song metadata, using client data:', error);
    }
  }

  // Count genre frequency with recency weighting
  // Phase 1.3: Recent songs (first in array) get higher weight
  const genreCounts = new Map<string, number>();
  const artistCounts = new Map<string, number>();
  let totalDuration = 0;
  let durationCount = 0;

  for (let i = 0; i < songsWithMetadata.length; i++) {
    const song = songsWithMetadata[i];

    // Phase 1.3: Recency weight - exponential decay from 1.0 (most recent) to 0.3 (oldest)
    // Recent queue songs get full weight, older playlist songs get progressively less
    const recencyWeight = Math.max(0.3, 1.0 - (i / songsWithMetadata.length) * 0.7);

    // Genre analysis - check both 'genre' and 'genres' fields
    const genreStr = (song as { genre?: string; genres?: string }).genre ||
                     (song as { genres?: string }).genres || '';
    if (genreStr && genreStr !== 'undefined') {
      // Split on common delimiters (some songs have "Rock, Alternative" etc)
      const genres = genreStr.split(/[,/;]/).map(g => g.trim().toLowerCase()).filter(Boolean);
      for (const genre of genres) {
        if (genre && genre !== 'unknown') {
          // Phase 1.3: Apply recency weight to genre counts
          const currentCount = genreCounts.get(genre) || 0;
          genreCounts.set(genre, currentCount + recencyWeight);
        }
      }
    }

    // Artist analysis (also with recency weight)
    if (song.artist) {
      const artist = song.artist.toLowerCase();
      const currentCount = artistCounts.get(artist) || 0;
      artistCounts.set(artist, currentCount + recencyWeight);
    }

    // Duration analysis
    if (song.duration && typeof song.duration === 'number') {
      totalDuration += song.duration;
      durationCount++;
    }
  }

  // Sort by weighted frequency
  const genres = Array.from(genreCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([genre]) => genre);

  const artists = Array.from(artistCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([artist]) => artist);

  console.log(`📊 [QueueContext] Extracted ${genres.length} unique genres, ${artists.length} unique artists from ${songsWithMetadata.length} songs`);

  return {
    genres,
    artists,
    avgDuration: durationCount > 0 ? totalDuration / durationCount : undefined,
  };
}

// Exported POST handler for testing
export async function POST({ request }: { request: Request }) {
    try {
      // Phase 3.3: Get user session for skip-based scoring
      const session = await auth.api.getSession({ headers: request.headers });
      const userId = session?.user?.id;

      const body = await request.json();
      const {
        currentSong,
        recentQueue,
        fullPlaylist,
        batchSize,
        excludeSongIds,
        excludeArtists,
        artistBatchCounts,
        genreExploration,
        skipAutoRefresh,
        // DJ matching settings
        djMatchingEnabled,
        djMatchingMinScore,
        // Profile-based recommendations flag
        useProfileBased,
        // Session genre counts for adaptive recommendations
        sessionGenreCounts,
        queueSongIds,
      } = body as {
        currentSong: Song;
        recentQueue?: Song[];
        fullPlaylist?: Song[];
        currentSongIndex?: number;
        batchSize: number;
        useFeedbackForPersonalization?: boolean;
        excludeSongIds?: string[];
        excludeArtists?: string[];
        artistBatchCounts?: Record<string, number>; // Phase 1.2: Artist counts for cross-batch diversity
        genreExploration?: number; // Phase 4.2: Genre exploration level 0-100
        skipAutoRefresh?: boolean;
        // DJ matching settings (BPM/energy/key)
        djMatchingEnabled?: boolean;
        djMatchingMinScore?: number;
        // Profile-based recommendations (drip-feed model)
        useProfileBased?: boolean;
        // Session genre counts for adaptive recommendations
        sessionGenreCounts?: Record<string, number>;
        /** Songs in the play queue (kept out even by the last-resort same-artist fallback). */
        queueSongIds?: string[];
      };

      if (!currentSong) {
        return new Response(
          JSON.stringify({ message: 'Current song is required' }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      console.log(`🎵 AI DJ: Getting similar songs for "${currentSong.artist} - ${currentSong.title}" (userId: ${userId || 'anonymous'})`);

      // Extract queue context for smarter fallback
      // Analyze genres and artists from recent queue to inform recommendations
      const queueContext = await extractQueueContext(recentQueue, fullPlaylist);

      // Phase 1.2: Add artist batch counts to queue context
      if (artistBatchCounts) {
        queueContext.artistBatchCounts = artistBatchCounts;
      }

      // Phase 4.2: Add genre exploration level to queue context
      if (genreExploration !== undefined) {
        queueContext.genreExploration = genreExploration;
      }

      // Boost session genres in queue context (session genres get 2× weight)
      if (sessionGenreCounts && Object.keys(sessionGenreCounts).length > 0) {
        const boostedGenres = new Map<string, number>();
        // Start with existing queue genres
        for (const genre of queueContext.genres) {
          boostedGenres.set(genre, (boostedGenres.get(genre) || 0) + 1);
        }
        // Add session genres with 2× weight
        for (const [genre, count] of Object.entries(sessionGenreCounts)) {
          boostedGenres.set(genre, (boostedGenres.get(genre) || 0) + count * 2);
        }
        // Re-sort genres by boosted weight
        queueContext.genres = Array.from(boostedGenres.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([genre]) => genre);
      }

      if (queueContext.genres.length > 0) {
        console.log(`📊 AI DJ: Queue context - genres: ${queueContext.genres.slice(0, 3).join(', ')}, artists: ${queueContext.artists.slice(0, 3).join(', ')}`);
      } else {
        // Debug: check if songs were provided but had no genres
        const songCount = (recentQueue?.length || 0) + (fullPlaylist?.slice(0, 20)?.length || 0);
        if (songCount > 0) {
          const sampleSong = recentQueue?.[0] || fullPlaylist?.[0];
          console.log(`⚠️ AI DJ: No genres found in ${songCount} queue songs. Sample song: "${sampleSong?.artist}" has genre: "${sampleSong?.genre}"`);
        }
      }

      // Server-side: pull songs played in the last 24 hours from listening_history
      // so exclusions survive across sessions (client ephemeral state expires)
      let recentHistoryIds: string[] = [];
      if (userId) {
        try {
          const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
          const rows = await db
            .select({ songId: listeningHistory.songId })
            .from(listeningHistory)
            .where(
              and(
                eq(listeningHistory.userId, userId),
                gte(listeningHistory.playedAt, cutoff),
              ),
            );
          recentHistoryIds = rows.map(r => r.songId).filter(Boolean);
          if (recentHistoryIds.length > 0) {
            console.log(`📊 AI DJ: Excluding ${recentHistoryIds.length} songs from last 24h listening history`);
          }
        } catch (err) {
          console.warn('⚠️ AI DJ: Failed to load listening history for exclusions:', err);
        }
      }

      // Merge client exclusions with server-side listening history
      const mergedExcludeSongIds = [...new Set([...(excludeSongIds || []), ...recentHistoryIds])];
      // The queue itself: never queued twice, even when the last-resort fallback lets songs played
      // lately back in.
      const queueIds = queueSongIds ?? fullPlaylist?.map((s) => s.id) ?? excludeSongIds ?? [];

      // Check if we should use profile-based recommendations (drip-feed model)
      // Profile-based uses ZERO API calls - all from pre-computed database
      let result: { songs: Song[]; source: string } | undefined;

      if (useProfileBased && userId) {
        // Check if user has profile data
        const profileDataExists = await hasProfileData(userId);

        if (profileDataExists) {
          console.log(`🎯 AI DJ: Using profile-based recommendations (zero API calls)`);

          const profileSongs = await getProfileBasedRecommendations(
            userId,
            currentSong,
            {
              limit: batchSize || 1,
              excludeSongIds: mergedExcludeSongIds,
              excludeArtists: excludeArtists || [],
              enforceDiversity: true,
            }
          );

          if (profileSongs.length > 0) {
            result = {
              songs: profileSongs,
              source: 'profile-based',
            };
            console.log(`✅ AI DJ: Got ${result.songs.length} recommendations from profile (zero API calls)`);
          } else {
            console.log(`⚠️ AI DJ: Profile pool exhausted, falling back to standard recommendations`);
          }
        }

        if (!result) {
          console.log(`⚠️ AI DJ: Profile unavailable or exhausted, falling back to standard recommendations`);
          // Fall through to standard recommendations
          result = await getRecommendations({
            mode: 'similar',
            currentSongId: currentSong.id,
            currentSong: {
              artist: currentSong.artist,
              title: currentSong.title || currentSong.name,
              genre: currentSong.genre || queueContext.genres[0],
              bpm: currentSong.bpm,
              key: currentSong.key,
              energy: currentSong.energy,
            },
            limit: batchSize || 3,
            excludeSongIds: mergedExcludeSongIds,
            queueSongIds: queueIds,
            excludeArtists: excludeArtists || [],
            queueContext,
            userId,
            djMatching: djMatchingEnabled ? {
              enabled: true,
              currentBpm: currentSong.bpm,
              currentKey: currentSong.key,
              currentEnergy: currentSong.energy,
              minDJScore: djMatchingMinScore ?? 0.5,
            } : undefined,
          });
          console.log(`✅ AI DJ: Got ${result.songs.length} recommendations from ${result.source}`);
        }
      } else {
        // Use the unified recommendations service with 'similar' mode
        // This uses Last.fm for song similarity
        result = await getRecommendations({
          mode: 'similar',
          currentSongId: currentSong.id, // AudioMuse neighbours are keyed by Navidrome id
          currentSong: {
            artist: currentSong.artist,
            title: currentSong.title || currentSong.name,
            genre: currentSong.genre || queueContext.genres[0], // Pass genre for fallback
            // DJ metadata for matching (passed from client if available)
            bpm: currentSong.bpm,
            key: currentSong.key,
            energy: currentSong.energy,
          },
          limit: batchSize || 3,
          excludeSongIds: mergedExcludeSongIds,
          queueSongIds: queueIds,
          excludeArtists: excludeArtists || [],
          queueContext, // Pass queue context for smarter fallback (includes artistBatchCounts)
          userId, // Phase 3.3: Pass userId for skip-based scoring
          // DJ matching settings for BPM/energy/key scoring
          djMatching: djMatchingEnabled ? {
            enabled: true,
            currentBpm: currentSong.bpm,
            currentKey: currentSong.key,
            currentEnergy: currentSong.energy,
            minDJScore: djMatchingMinScore ?? 0.5,
          } : undefined,
        });

        console.log(`✅ AI DJ: Got ${result.songs.length} recommendations from ${result.source}`);
      }

      // Phase 4.1: Calculate artist fatigue for the recommended artists
      const artistFatigueCooldowns: Record<string, number> = {};

      if (userId) {
        try {
          const { calculateArtistFatigue } = await import('@/lib/services/artist-fatigue');

          // Get unique artists from recommendations
          const recommendedArtists = [...new Set(result.songs.map(s => s.artist).filter(Boolean))];

          if (recommendedArtists.length > 0) {
            const fatigueMap = await calculateArtistFatigue(userId, recommendedArtists);

            // Build cooldown map for artists that hit fatigue threshold
            for (const [artist, fatigue] of fatigueMap.entries()) {
              if (fatigue.onCooldown && fatigue.cooldownUntil) {
                artistFatigueCooldowns[artist.toLowerCase()] = fatigue.cooldownUntil;

                console.log(`⚠️ Artist fatigue: ${artist} on cooldown until ${new Date(fatigue.cooldownUntil).toLocaleString()} (${fatigue.playedSongs}/${fatigue.totalSongs} songs played)`);
              }
            }
          }
        } catch (error) {
          console.warn('Artist fatigue calculation failed:', error);
          // Non-blocking - continue without fatigue data
        }
      }

      // Safe Mode: filter explicit songs if user has safeMode enabled
      if (userId && result.songs.length > 0) {
        try {
          const prefs = await db.select()
            .from(userPreferences)
            .where(eq(userPreferences.userId, userId))
            .limit(1);

          const safeMode = prefs[0]?.playbackSettings?.safeMode ?? false;

          if (safeMode) {
            const { filterExplicitSongs } = await import('@/lib/services/explicit-content');
            const filtered = await filterExplicitSongs(result.songs);
            const removedCount = result.songs.length - filtered.length;
            if (removedCount > 0) {
              console.log(`🔒 Safe Mode: Filtered ${removedCount} explicit song(s)`);
            }
            result.songs = filtered;
          }
        } catch (error) {
          console.warn('Safe Mode filtering failed:', error);
          // Non-blocking — continue with unfiltered results
        }
      }

      // Assign reason strings to each recommendation
      const topGenre = queueContext.genres[0];
      const recommendationsWithReasons = result.songs.map((song: Song) => {
        let reason: string;
        if (result.source === 'lastfm') {
          reason = `Similar to ${currentSong.artist || 'your music'}`;
        } else if (result.source === 'profile-based') {
          reason = 'Based on your music profile';
        } else {
          reason = topGenre ? `Matches your ${topGenre} taste` : 'AI DJ recommendation';
        }
        return { ...song, reason };
      });

      return new Response(
        JSON.stringify({
          recommendations: recommendationsWithReasons,
          skipAutoRefresh: skipAutoRefresh || false,
          source: result.source,
          artistFatigueCooldowns, // Phase 4.1: Send artist fatigue info to client
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    } catch (error) {
      console.error('AI DJ API error:', error);
      return new Response(
        JSON.stringify({
          message: error instanceof Error ? error.message : 'Failed to generate AI DJ recommendations',
        }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
}

export const Route = createFileRoute("/api/ai-dj/recommendations")({
  server: {
    handlers: {
  POST
    },
  },
});
