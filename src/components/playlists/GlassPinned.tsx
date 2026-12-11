import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, AudioWaveform, Clock, Heart, ListMusic, Pin, Sparkles, X } from 'lucide-react';
import { GlassSheet, SheetLabel, SheetRow } from '@/components/glass/GlassSheet';
import { GlassAlbums, GlassSectionHead, type GlassAlbum } from '@/components/glass/rows';
import { getCoverArtUrl } from '@/components/ui/album-art';
import { isLikedSongsPlaylist } from '@/lib/playlists/liked';
import { getRecentlyAddedAlbums } from '@/lib/services/navidrome';
import { MAX_PINS, playlistPin, useLibraryPins, type PinKey } from '@/lib/library/pins';
import { cn } from '@/lib/utils';

/**
 * The pinned tiles and the "New in your library" strip, shared by Home and Library. Pins live in
 * one store (lib/library/pins.ts), so pinning from a ⋯ menu on one page shows on the other.
 */

/** What a pin or a cover needs to know about a playlist. */
export interface PinPlaylist {
  id: string;
  name: string;
  navidromeId?: string | null;
  smartPlaylistCriteria?: unknown;
  isLikedSongs?: boolean | null;
}

export type PlaylistKind = 'liked' | 'playlist' | 'smart' | 'set';
export function playlistKind(p: PinPlaylist): PlaylistKind {
  if (isLikedSongsPlaylist(p)) return 'liked';
  if (p.smartPlaylistCriteria) return 'smart';
  if (/^(lab set|live set)\b/i.test(p.name)) return 'set';
  return 'playlist';
}
export const playlistName = (p: PinPlaylist) => (isLikedSongsPlaylist(p) ? 'Liked Songs' : p.name);
export const pinKeyOf = (p: PinPlaylist): PinKey => (playlistKind(p) === 'liked' ? 'liked' : playlistPin(p.id));

/** Cover tile: the Navidrome collage, or a tinted icon when there isn't one. */
export function PlaylistCover({ p, className, iconClass = 'size-6' }: { p: PinPlaylist; className?: string; iconClass?: string }) {
  const kind = playlistKind(p);
  const [broken, setBroken] = useState(false);
  const url = p.navidromeId && kind !== 'liked' && !broken ? getCoverArtUrl(`pl-${p.navidromeId}`, 240) : null;
  if (kind === 'liked') {
    return (
      <span className={cn('grid shrink-0 place-items-center bg-[linear-gradient(135deg,oklch(0.45_0.24_285),oklch(0.72_0.12_200))] text-white', className)}>
        <Heart className={cn(iconClass, 'fill-current')} />
      </span>
    );
  }
  if (url) {
    return <img src={url} alt="" loading="lazy" onError={() => setBroken(true)} className={cn('shrink-0 bg-foreground/10 object-cover', className)} />;
  }
  const Icon = kind === 'smart' ? Sparkles : kind === 'set' ? AudioWaveform : ListMusic;
  return (
    <span className={cn('grid shrink-0 place-items-center bg-foreground/10 text-muted-foreground', kind === 'smart' && 'text-primary', className)}>
      <Icon className={iconClass} />
    </span>
  );
}

/** Recently Added's cover: a clock on a teal wash (it has no collage). */
export function RecentCover({ className, iconClass = 'size-6' }: { className?: string; iconClass?: string }) {
  return (
    <span className={cn('grid shrink-0 place-items-center bg-[linear-gradient(135deg,oklch(0.55_0.16_165),oklch(0.45_0.2_250))] text-white', className)}>
      <Clock className={iconClass} />
    </span>
  );
}

/** A pin resolved for display: Recently Added, or a playlist (Liked Songs included). */
type PinItem = { key: PinKey; recent: true; name: string } | { key: PinKey; recent?: false; p: PinPlaylist; name: string };

/** Pins in your order; a pinned playlist that's gone (deleted elsewhere) just doesn't show. */
export function usePinItems(playlists: PinPlaylist[]) {
  const pins = useLibraryPins();
  const items = useMemo(() => {
    const byId = new Map(playlists.map((p) => [p.id, p]));
    const liked = playlists.find((p) => playlistKind(p) === 'liked');
    const out: PinItem[] = [];
    for (const key of pins.pins) {
      if (key === 'recent') out.push({ key, recent: true, name: 'Recently Added' });
      else {
        const p = key === 'liked' ? liked : byId.get(key.slice(3));
        if (p) out.push({ key, p, name: playlistName(p) });
      }
    }
    return out;
  }, [playlists, pins.pins]);
  return { ...pins, items, liked: playlists.find((p) => playlistKind(p) === 'liked') };
}

function PinTile({ item }: { item: PinItem }) {
  const cls = 'glass-surface flex h-[54px] min-w-0 items-center gap-2.5 overflow-hidden rounded-[14px] pr-2.5 text-foreground [-webkit-tap-highlight-color:transparent]';
  return item.recent ? (
    <Link to="/playlists/recent" className={cls}>
      <RecentCover className="size-[54px]" iconClass="size-5" />
      <span className="line-clamp-2 text-[13px] font-semibold leading-[1.2]">{item.name}</span>
    </Link>
  ) : (
    <Link to="/playlists/$id" params={{ id: item.p.id }} className={cls}>
      <PlaylistCover p={item.p} className="size-[54px]" iconClass="size-5" />
      <span className="line-clamp-2 text-[13px] font-semibold leading-[1.2]">{item.name}</span>
    </Link>
  );
}

/** Pinned: two-up tiles (four across on wide screens) with Edit → reorder / unpin / add back. */
export function PinnedSection({ playlists, className }: { playlists: PinPlaylist[]; className?: string }) {
  const { items, liked, pins, move, toggle, full } = usePinItems(playlists);
  const [open, setOpen] = useState(false);
  const pinned = new Set(pins);
  return (
    <>
      {items.length > 0 ? (
        <section aria-label="Pinned" className={className}>
          <GlassSectionHead
            title="Pinned"
            action={
              <button type="button" onClick={() => setOpen(true)} className="text-[13px] font-semibold text-primary">
                Edit
              </button>
            }
          />
          <div className="mt-2 grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-2.5">
            {items.map((item) => <PinTile key={item.key} item={item} />)}
          </div>
        </section>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className={cn('flex items-center gap-1.5 text-[13px] font-semibold text-primary', className)}>
          <Pin className="size-4" /> Pin playlists to the top
        </button>
      )}

      <GlassSheet open={open} onOpenChange={setOpen} title="Pinned" description="Reorder or unpin what sits at the top of Home and Library">
        {items.length === 0 && <p className="px-2 py-3 text-[13px] text-muted-foreground">Nothing pinned. Pin a playlist from its ⋯ menu in Library, or add one below.</p>}
        {items.map((item, i) => (
          <div key={item.key} className="flex min-h-14 items-center gap-2 px-2 py-1">
            {item.recent ? <RecentCover className="size-10 rounded-xl" iconClass="size-5" /> : <PlaylistCover p={item.p} className="size-10 rounded-xl" iconClass="size-5" />}
            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{item.name}</span>
            <button
              type="button"
              aria-label={`Move ${item.name} up`}
              disabled={i === 0}
              onClick={() => move(item.key, -1)}
              className="grid size-10 place-items-center rounded-full text-foreground/80 disabled:opacity-30"
            >
              <ArrowUp className="size-5" />
            </button>
            <button
              type="button"
              aria-label={`Move ${item.name} down`}
              disabled={i === items.length - 1}
              onClick={() => move(item.key, 1)}
              className="grid size-10 place-items-center rounded-full text-foreground/80 disabled:opacity-30"
            >
              <ArrowDown className="size-5" />
            </button>
            <button type="button" aria-label={`Unpin ${item.name}`} onClick={() => toggle(item.key)} className="grid size-10 place-items-center rounded-full text-muted-foreground">
              <X className="size-5" />
            </button>
          </div>
        ))}
        {(!pinned.has('recent') || (liked && !pinned.has('liked'))) && <SheetLabel>ADD</SheetLabel>}
        {!pinned.has('recent') && (
          <SheetRow icon={<Clock className="size-5" />} title="Recently Added" sub="The newest songs in your library" disabled={full} onClick={() => toggle('recent')} />
        )}
        {liked && !pinned.has('liked') && <SheetRow icon={<Heart className="size-5" />} title="Liked Songs" disabled={full} onClick={() => toggle('liked')} />}
        <p className="px-2 pt-2 text-xs text-muted-foreground">Pin any playlist from its ⋯ menu in Library · up to {MAX_PINS} · saved on this device</p>
      </GlassSheet>
    </>
  );
}

/** The newest albums as a sideways strip (the dashboard's old "Recently added" cards). */
export function NewInLibrary({ className }: { className?: string }) {
  const q = useQuery({
    queryKey: ['recently-added', 'albums'],
    queryFn: () => getRecentlyAddedAlbums(20),
    staleTime: 5 * 60 * 1000,
  });
  const albums: GlassAlbum[] = (q.data ?? []).slice(0, 12).map((a) => ({
    id: a.id,
    name: a.name,
    artist: a.albumArtist || a.artist || '',
    artistId: a.artistId,
  }));
  if (albums.length === 0) return null;
  return (
    <section className={cn('space-y-2', className)}>
      <GlassSectionHead
        title="New in your library"
        action={
          <Link to="/playlists/recent" className="text-[13px] font-semibold text-primary">
            See all
          </Link>
        }
      />
      <GlassAlbums albums={albums} layout="strip" onOpen={() => {}} />
    </section>
  );
}
