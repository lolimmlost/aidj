import { useMemo, useState } from 'react';
import { Link, useRouter } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, Clock, Loader2, Pin, Play, Shuffle } from 'lucide-react';
import { GlassColumn, GlassPage } from '@/components/glass/GlassPage';
import { GlassBackPill } from '@/components/glass/GlassBackPill';
import { GlassAlbums, GlassSectionHead, GlassSongRow, fmt, type GlassAlbum } from '@/components/glass/rows';
import { useGlassSongSheet } from '@/components/glass/useGlassSongSheet';
import { getRecentlyAddedAlbums, getRecentlyAddedSongs } from '@/lib/services/navidrome';
import type { Song } from '@/lib/services/navidrome/types';
import { useAudioStore } from '@/lib/stores/audio';
import { useSongFeedback } from '@/lib/hooks/useSongFeedback';
import { useLibraryPins } from '@/lib/library/pins';
import { toast } from '@/lib/toast';

const PAGE = 100;
const MAX_SONGS = 500;

/** "Today", "Yesterday", "3 days ago", "Nov 2". */
export function addedLabel(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(+t)) return '';
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(t)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return t.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

type AddedSong = Song & { createdAt?: string };

/**
 * Recently Added as a playlist: the newest songs in the library (by when Navidrome first saw the
 * file), the newest albums as a strip, Play and Shuffle. It can be pinned to the top of Library.
 */
export function GlassRecentlyAdded() {
  const router = useRouter();
  const [limit, setLimit] = useState(PAGE);
  const { pins, toggle } = useLibraryPins();
  const pinned = pins.includes('recent');

  const songsQ = useQuery({
    queryKey: ['recently-added', 'songs', limit],
    queryFn: () => getRecentlyAddedSongs(limit) as Promise<AddedSong[]>,
    staleTime: 5 * 60 * 1000,
    placeholderData: (prev) => prev,
  });
  const albumsQ = useQuery({
    queryKey: ['recently-added', 'albums'],
    queryFn: () => getRecentlyAddedAlbums(20),
    staleTime: 5 * 60 * 1000,
  });
  const songs = useMemo(() => songsQ.data ?? [], [songsQ.data]);
  const albums: GlassAlbum[] = (albumsQ.data ?? []).map((a) => ({
    id: a.id,
    name: a.name,
    artist: a.albumArtist || a.artist || '',
    artistId: a.artistId,
    sub: [a.albumArtist || a.artist, addedLabel(a.createdAt)].filter(Boolean).join(' · '),
  }));

  const playSong = useAudioStore((s) => s.playSong);
  const playShuffled = useAudioStore((s) => s.playShuffled);
  const storePlaylist = useAudioStore((s) => s.playlist);
  const currentSongIndex = useAudioStore((s) => s.currentSongIndex);
  const currentId = useMemo(() => storePlaylist[currentSongIndex]?.id, [storePlaylist, currentSongIndex]);

  const { data: feedback } = useSongFeedback(useMemo(() => songs.map((s) => s.id), [songs]));
  const sheet = useGlassSongSheet(feedback?.liked);

  const play = (s?: Song) => {
    if (!songs.length) return;
    playSong((s ?? songs[0]).id, songs);
    if (!s) toast.success('Playing Recently Added', { description: `${songs.length} songs` });
  };
  const shuffle = () => {
    if (!songs.length) return;
    playShuffled(songs);
    toast.success('Shuffling Recently Added');
  };
  const back = () => void router.navigate({ to: '/playlists' });
  const lastAdded = addedLabel(songs[0]?.createdAt);

  return (
    <GlassPage className="pb-28">
      <GlassColumn>
        <div className="relative">
          <div
            aria-hidden
            className="pointer-events-none absolute -inset-x-4 -top-24 h-[440px]"
            style={{ background: 'linear-gradient(180deg, oklch(0.55 0.16 165 / 0.55) 0%, transparent 100%)' }}
          />
          <Link
            to="/playlists"
            className="relative -ml-1.5 -mt-1 mb-1 flex h-11 w-fit items-center gap-0.5 pr-2 text-[15px] font-semibold text-foreground/80 [-webkit-tap-highlight-color:transparent]"
          >
            <ChevronLeft className="size-[18px] shrink-0" strokeWidth={2.4} />
            Library
          </Link>
          <GlassBackPill
            title="Recently Added"
            backLabel="Back to Library"
            onBack={back}
            action={
              <button
                type="button"
                onClick={() => play()}
                aria-label="Play Recently Added"
                className="grid size-11 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
              >
                <Play className="ml-0.5 size-5 fill-current" />
              </button>
            }
          />

          <div className="relative flex items-end gap-4 pt-2">
            <span className="grid size-[120px] shrink-0 place-items-center rounded-2xl bg-[linear-gradient(135deg,oklch(0.55_0.16_165),oklch(0.45_0.2_250))] text-white shadow-[0_18px_40px_rgb(0_0_0/0.4)]">
              <Clock className="size-12" />
            </span>
            <div className="min-w-0 pb-1">
              <h1 className="font-display text-[26px] font-extrabold leading-8 tracking-[-0.03em]">Recently Added</h1>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {songs.length ? `${songs.length} newest songs` : 'The newest songs in your library'}
                {lastAdded ? ` · last added ${/^[TY]|days/.test(lastAdded) ? lastAdded.toLowerCase() : lastAdded}` : ''}
              </p>
            </div>
          </div>

          <div className="relative mt-2 flex h-14 items-center gap-1">
            <button
              type="button"
              onClick={() => toggle('recent')}
              aria-pressed={pinned}
              aria-label={pinned ? 'Pinned to Library (tap to unpin)' : 'Pin to Library'}
              className="-ml-2.5 grid size-11 place-items-center rounded-full text-foreground/80"
            >
              <Pin className={pinned ? 'size-[22px] fill-current text-primary' : 'size-[22px]'} />
            </button>
            <span className="flex-1" />
            <button type="button" onClick={shuffle} disabled={!songs.length} aria-label="Shuffle" className="grid size-11 place-items-center rounded-full text-foreground/80 disabled:opacity-40">
              <Shuffle className="size-[22px]" />
            </button>
            <button
              type="button"
              onClick={() => play()}
              disabled={!songs.length}
              aria-label="Play Recently Added"
              className="grid size-14 place-items-center rounded-full bg-primary text-primary-foreground shadow-[0_8px_24px_color-mix(in_oklch,var(--primary)_45%,transparent)] disabled:opacity-40"
            >
              <Play className="ml-0.5 size-5 fill-current" />
            </button>
          </div>

          {albums.length > 0 && (
            <section className="relative mt-3 space-y-2">
              <GlassSectionHead title="New albums" />
              <GlassAlbums albums={albums} layout="strip" onOpen={() => {}} />
            </section>
          )}

          <section className="relative mt-5">
            <GlassSectionHead title="Songs" />
            {songsQ.isLoading && (
              <div className="mt-2 space-y-2">
                {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="h-[60px] animate-pulse rounded-xl bg-foreground/5" />)}
              </div>
            )}
            {songsQ.error != null && <p className="py-10 text-center text-sm text-destructive">Couldn’t load recently added songs.</p>}
            <div className="mt-1 flex flex-col">
              {songs.map((s) => (
                <GlassSongRow
                  key={s.id}
                  song={s}
                  playing={s.id === currentId}
                  onPlay={() => play(s)}
                  onMore={() => sheet.open(s)}
                  sub={[s.artist || 'Unknown artist', addedLabel(s.createdAt), s.duration ? fmt(s.duration) : ''].filter(Boolean).join(' · ')}
                />
              ))}
            </div>
            {songs.length >= limit && limit < MAX_SONGS && (
              <button
                type="button"
                onClick={() => setLimit((l) => Math.min(MAX_SONGS, l + PAGE))}
                disabled={songsQ.isFetching}
                className="glass-surface mx-auto mt-3 flex h-10 items-center gap-2 rounded-full px-5 text-[13px] font-semibold"
              >
                {songsQ.isFetching ? <Loader2 className="size-4 animate-spin" /> : null}
                Show more
              </button>
            )}
          </section>
        </div>
      </GlassColumn>
      {sheet.element}
    </GlassPage>
  );
}
