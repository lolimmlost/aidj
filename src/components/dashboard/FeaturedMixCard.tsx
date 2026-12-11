import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Disc3, Pause, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { getCoverArtUrl } from '@/components/ui/album-art';
import { useAudioStore } from '@/lib/stores/audio';
import { FEATURED_MIX_ID } from '@/lib/config/featured-mix';
import { mixDisplayTitle, parseMixTracklist } from '@/lib/utils/mix-tracklist';
import { cn } from '@/lib/utils';

export interface MixSong {
  id: string;
  title: string;
  album?: string;
  albumId: string;
  artist?: string;
  artistId?: string;
  duration: number;
  track?: number;
  comment?: string;
}

const PREVIEW_TRACKS = 6;

export function useMixSong(id: string) {
  return useQuery({
    queryKey: ['featured-mix', id],
    enabled: !!id,
    queryFn: async () => {
      const res = await fetch(`/api/navidrome/rest/getSong?id=${encodeURIComponent(id)}`);
      if (!res.ok) return null;
      const data = await res.json();
      return (data['subsonic-response']?.song as MixSong | undefined) ?? null;
    },
    staleTime: 30 * 60 * 1000,
  });
}

/** Play / pause / resume one mix; shared by the classic and glass cards. */
function useMixPlayback(mix: MixSong | null | undefined) {
  const isCurrent = useAudioStore((s) => !!mix && s.playlist[s.currentSongIndex]?.id === mix.id);
  const isPlaying = useAudioStore((s) => s.isPlaying);
  const playSong = useAudioStore((s) => s.playSong);
  const setIsPlaying = useAudioStore((s) => s.setIsPlaying);

  const toggle = () => {
    if (!mix) return;
    if (isCurrent) {
      setIsPlaying(!isPlaying);
      return;
    }
    playSong(mix.id, [{
      id: mix.id,
      name: mix.title,
      title: mix.title,
      artist: mix.artist,
      artistId: mix.artistId,
      album: mix.album,
      albumId: mix.albumId,
      url: `/api/navidrome/stream/${mix.id}`,
      duration: mix.duration,
      track: mix.track ?? 0,
    }]);
    setIsPlaying(true);
  };

  return { isCurrent, playingThis: isCurrent && isPlaying, toggle };
}

/** One published AIDJ mix, highlighted at the top of the dashboard (#351). Renders nothing if the mix isn't found. */
export function FeaturedMixCard({ songId = FEATURED_MIX_ID }: { songId?: string }) {
  const { data: mix, isLoading } = useMixSong(songId);
  const [expanded, setExpanded] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);
  const { isCurrent, playingThis, toggle: handlePlay } = useMixPlayback(mix);

  if (!songId) return null;
  if (isLoading) return <Skeleton className="h-44 w-full rounded-2xl" />;
  if (!mix) return null;

  const tracks = parseMixTracklist(mix.comment);
  const shown = expanded ? tracks : tracks.slice(0, PREVIEW_TRACKS);
  const minutes = Math.round(mix.duration / 60);
  const coverUrl = getCoverArtUrl(mix.albumId, 280);

  return (
    <section
      aria-labelledby="featured-mix-title"
      className="relative overflow-hidden rounded-2xl border bg-gradient-to-br from-primary/15 via-card to-card p-5 sm:p-6"
    >
      <div className="flex items-center gap-4 sm:gap-6">
        <div className="relative size-20 shrink-0 sm:size-28">
          {/* The mix album's cover.jpg (#360); the disc stands in if it won't load */}
          {coverUrl && !coverFailed ? (
            <img
              src={coverUrl}
              alt=""
              className="size-full rounded-xl object-cover shadow-md"
              onError={() => setCoverFailed(true)}
            />
          ) : (
            <div className="grid size-full place-items-center rounded-xl bg-primary/15 text-primary">
              <Disc3 className={cn('size-10 sm:size-14', playingThis && 'motion-safe:animate-[spin_4s_linear_infinite]')} aria-hidden />
            </div>
          )}
          {playingThis && coverUrl && !coverFailed && (
            <span className="absolute -bottom-1.5 -right-1.5 grid size-7 place-items-center rounded-full bg-primary text-primary-foreground shadow ring-2 ring-card">
              <Disc3 className="size-4 motion-safe:animate-[spin_4s_linear_infinite]" aria-hidden />
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium uppercase tracking-wider text-primary">
            Featured mix{mix.album ? ` · ${mix.album}` : ''}
          </p>
          <h2 id="featured-mix-title" className="mt-1 truncate text-xl font-bold sm:text-2xl">
            {mixDisplayTitle(mix.title)}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {[mix.artist, `${minutes} min`, tracks.length ? `${tracks.length} tracks` : null].filter(Boolean).join(' · ')}
          </p>
          <Button size="lg" className="mt-3 gap-2 rounded-full" onClick={handlePlay}>
            {playingThis ? <Pause className="size-4 fill-current" /> : <Play className="size-4 fill-current" />}
            {playingThis ? 'Pause' : isCurrent ? 'Resume' : 'Play mix'}
          </Button>
        </div>
      </div>

      {tracks.length > 0 && (
        <div className="mt-4 border-t pt-3">
          <ol className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2" aria-label="Tracklist">
            {shown.map((t) => (
              <li key={`${t.position}-${t.time}`} className="flex min-w-0 gap-3 text-sm">
                <span className="w-11 shrink-0 tabular-nums text-muted-foreground">{t.time}</span>
                <span className="min-w-0 truncate">
                  <span className="font-medium">{t.title}</span>
                  {t.artist && <span className="text-muted-foreground"> · {t.artist}</span>}
                </span>
              </li>
            ))}
          </ol>
          {tracks.length > PREVIEW_TRACKS && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              aria-expanded={expanded}
            >
              {expanded ? 'Show less' : `Show all ${tracks.length}`}
              <ChevronDown className={cn('size-3.5 transition-transform', expanded && 'rotate-180')} aria-hidden />
            </button>
          )}
        </div>
      )}
    </section>
  );
}

const GLASS_PREVIEW_TRACKS = 4;

/**
 * Glass design: the featured mix as a frosted card on Home — cover, title, a play pill and the
 * first few tracks of the tracklist (Show all opens the rest in place). Renders nothing while
 * loading or if the mix isn't found, so Home doesn't jump around.
 */
export function GlassFeaturedMix({ songId = FEATURED_MIX_ID, className }: { songId?: string; className?: string }) {
  const { data: mix } = useMixSong(songId);
  const [expanded, setExpanded] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);
  const { isCurrent, playingThis, toggle } = useMixPlayback(mix);

  if (!songId || !mix) return null;

  const tracks = parseMixTracklist(mix.comment);
  const shown = expanded ? tracks : tracks.slice(0, GLASS_PREVIEW_TRACKS);
  const minutes = Math.round(mix.duration / 60);
  const coverUrl = getCoverArtUrl(mix.albumId, 240);

  return (
    <section aria-labelledby="glass-featured-mix" className={cn('glass-surface relative overflow-hidden rounded-[20px] p-4', className)}>
      <div className="flex items-center gap-4">
        <div className="relative size-[88px] shrink-0">
          {coverUrl && !coverFailed ? (
            <img
              src={coverUrl}
              alt=""
              onError={() => setCoverFailed(true)}
              className="size-full rounded-xl bg-muted object-cover shadow-[0_14px_30px_-12px_rgb(0_0_0/0.6)]"
            />
          ) : (
            <span className="grid size-full place-items-center rounded-xl bg-primary/15 text-primary">
              <Disc3 className="size-10" aria-hidden />
            </span>
          )}
          {playingThis && (
            <span className="absolute -bottom-1.5 -right-1.5 grid size-7 place-items-center rounded-full bg-primary text-primary-foreground shadow">
              <Disc3 className="size-4 motion-safe:animate-[spin_4s_linear_infinite]" aria-hidden />
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-[10px] tracking-[0.14em] text-primary">
            FEATURED MIX{mix.album ? ` · ${mix.album.toUpperCase()}` : ''}
          </p>
          <h2 id="glass-featured-mix" className="mt-1 line-clamp-2 font-display text-[17px] font-bold leading-[22px] tracking-[-0.01em]">
            {mixDisplayTitle(mix.title)}
          </h2>
          <p className="mt-0.5 truncate text-[13px] text-muted-foreground">
            {[mix.artist, `${minutes} min`, tracks.length ? `${tracks.length} tracks` : null].filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>

      <button
        type="button"
        onClick={toggle}
        className="mt-3.5 flex h-11 w-full items-center justify-center gap-2 rounded-full bg-primary text-[15px] font-semibold text-primary-foreground shadow-[0_14px_34px_-14px_color-mix(in_oklch,var(--primary)_80%,transparent)] transition-transform duration-[120ms] [-webkit-tap-highlight-color:transparent] active:scale-[0.97]"
      >
        {playingThis ? <Pause className="size-4 fill-current" aria-hidden /> : <Play className="size-4 fill-current" aria-hidden />}
        {playingThis ? 'Pause' : isCurrent ? 'Resume' : 'Play mix'}
      </button>

      {tracks.length > 0 && (
        <div className="mt-3.5 border-t border-foreground/10 pt-2.5">
          <ol aria-label="Tracklist" className="grid gap-x-6 gap-y-1.5 md:grid-cols-2">
            {shown.map((t) => (
              <li key={`${t.position}-${t.time}`} className="flex min-w-0 gap-3 text-[13px] leading-5">
                <span className="w-11 shrink-0 font-mono text-[11px] leading-5 text-muted-foreground tabular-nums">{t.time}</span>
                <span className="min-w-0 truncate">
                  <span className="font-semibold">{t.title}</span>
                  {t.artist && <span className="text-muted-foreground"> · {t.artist}</span>}
                </span>
              </li>
            ))}
          </ol>
          {tracks.length > GLASS_PREVIEW_TRACKS && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="mt-1.5 inline-flex h-9 items-center gap-1 text-[13px] font-semibold text-primary [-webkit-tap-highlight-color:transparent]"
            >
              {expanded ? 'Show less' : `Show all ${tracks.length}`}
              <ChevronDown className={cn('size-4 transition-transform duration-200', expanded && 'rotate-180')} aria-hidden />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
