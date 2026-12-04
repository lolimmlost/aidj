import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { toast } from '@/lib/toast';
import { useAudioStore } from '@/lib/stores/audio';
import { useSongFeedback } from '@/hooks/useSongFeedback';
import { queryKeys } from '@/lib/query';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';
import { cn } from '@/lib/utils';

type Thumb = 'thumbs_up' | 'thumbs_down';

/** Where a pick came from, or null when you chose the song yourself (no thumbs then). */
export function usePickSource(songId: string | undefined): 'ai_dj' | 'autoplay' | null {
  const ai = useAudioStore((s) => (songId ? s.aiQueuedSongIds.has(songId) : false));
  const auto = useAudioStore((s) => (songId ? s.autoplayQueuedSongIds.has(songId) : false));
  if (auto) return 'autoplay';
  if (ai) return 'ai_dj';
  return null;
}

/**
 * 👍 / 👎 on the song that is playing, when the AI DJ or Autoplay picked it. The queue already has
 * thumbs on upcoming picks; once a pick starts playing it lost them, which is exactly when you can
 * judge it. 👎 also skips it (`onSkip`, default: the store's next song), like a bad pick should.
 */
export function PickFeedback({
  song,
  onSkip,
  className,
  iconClass = 'size-5',
  tone = 'light',
}: {
  song: { id: string; title?: string; name?: string; artist?: string };
  onSkip?: () => void;
  className?: string;
  iconClass?: string;
  /** light = on the dark full-screen player; theme = on glass surfaces */
  tone?: 'light' | 'theme';
}) {
  const source = usePickSource(song.id);
  const queryClient = useQueryClient();
  const { data } = useSongFeedback(source ? [song.id] : []);
  const [local, setLocal] = useState<Record<string, Thumb>>({});
  if (!source) return null;

  const skip = onSkip ?? (() => useAudioStore.getState().nextSong());
  const current: Thumb | null = local[song.id] ?? data?.feedback?.[song.id] ?? null;
  const title = song.title || song.name || '';
  const artist = song.artist || '';

  const send = async (type: Thumb) => {
    if (current === type) {
      if (type === 'thumbs_down') skip();
      return;
    }
    setLocal((p) => ({ ...p, [song.id]: type }));
    if (type === 'thumbs_down') skip();
    try {
      const res = await fetch('/api/recommendations/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ songId: song.id, songArtistTitle: formatArtistTitle(artist, title), feedbackType: type, source }),
      });
      if (!res.ok && res.status !== 409) throw new Error(`HTTP ${res.status}`);
      queryClient.invalidateQueries({ queryKey: queryKeys.feedback.all() });
      toast.success(type === 'thumbs_up' ? `Good pick: "${title}". The AI DJ will lean into this.` : `Bad pick: "${title}" skipped, and won't be recommended again.`, { duration: 2400 });
    } catch {
      setLocal((p) => {
        const next = { ...p };
        delete next[song.id];
        return next;
      });
      toast.error('Couldn’t save that. Try again.');
    }
  };

  const btn = cn(
    'grid size-11 shrink-0 place-items-center rounded-full [-webkit-tap-highlight-color:transparent] transition-colors',
    tone === 'light' ? 'text-white/70 hover:text-white' : 'text-muted-foreground hover:text-foreground',
  );
  return (
    <div className={cn('flex items-center', className)} role="group" aria-label={source === 'autoplay' ? 'Rate this Autoplay pick' : 'Rate this AI DJ pick'}>
      <button type="button" className={cn(btn, current === 'thumbs_up' && 'text-success hover:text-success')} aria-label="Good pick" aria-pressed={current === 'thumbs_up'} onClick={() => send('thumbs_up')}>
        <ThumbsUp className={cn(iconClass, current === 'thumbs_up' && 'fill-current')} />
      </button>
      <button type="button" className={cn(btn, current === 'thumbs_down' && 'text-destructive hover:text-destructive')} aria-label="Bad pick, skip it" aria-pressed={current === 'thumbs_down'} onClick={() => send('thumbs_down')}>
        <ThumbsDown className={cn(iconClass, current === 'thumbs_down' && 'fill-current')} />
      </button>
    </div>
  );
}
