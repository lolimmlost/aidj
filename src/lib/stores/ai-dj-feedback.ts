import type { Song } from '@/lib/types/song';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';
import type { AudioState } from './audio';

/** What you think of a song, for the AI DJ to learn from. */
export function sendFeedback(song: Song, feedbackType: 'thumbs_up' | 'thumbs_down', source: string): Promise<Response> {
  return fetch('/api/recommendations/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      songId: song.id,
      songArtistTitle: formatArtistTitle(song.artist, song.title || song.name),
      feedbackType,
      source,
    }),
  });
}

/**
 * You left a song, skipped or heard. If the AI DJ picked it, it learns from that. What to change in the store:
 * the skips in a row (it picks less often then) and the genres of this session.
 */
export function learnFrom(s: Pick<AudioState, 'aiQueuedSongIds' | 'aiDJConsecutiveSkips' | 'aiDJSessionGenreCounts'>, song: Song, how: 'skipped' | 'heard'): Partial<AudioState> {
  if (!s.aiQueuedSongIds.has(song.id)) return {};
  if (how === 'skipped') {
    sendFeedback(song, 'thumbs_down', 'ai_dj_skip').catch(() => {});
    return { aiDJConsecutiveSkips: s.aiDJConsecutiveSkips + 1 };
  }
  sendFeedback(song, 'thumbs_up', 'ai_dj_listen_through').catch(() => {});
  const genre = song.genre?.toLowerCase();
  return {
    aiDJConsecutiveSkips: 0,
    ...(genre ? { aiDJSessionGenreCounts: { ...s.aiDJSessionGenreCounts, [genre]: (s.aiDJSessionGenreCounts[genre] || 0) + 1 } } : {}),
  };
}
