import { lazy, memo, Suspense, useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowDown, ArrowUp, ArrowUpDown, Check, Clock, Download, GripVertical, Heart, LayoutGrid, List, ListMusic, ListPlus, Loader2,
  MoreHorizontal, Pin, PinOff, Play, Plus, RefreshCw, Search, Shuffle, Sparkles, Trash2, Upload, WifiOff, X, AudioWaveform,
} from 'lucide-react';
import { GlassColumn, GlassPage } from '@/components/glass/GlassPage';
import { GlassSheet, SheetLabel, SheetRow } from '@/components/glass/GlassSheet';
import { GlassAlbums, GlassSectionHead, type GlassAlbum } from '@/components/glass/rows';
import { getRecentlyAddedAlbums } from '@/lib/services/navidrome';
import { MAX_PINS, playlistPin, useLibraryPins, type PinKey } from '@/lib/library/pins';
import { fullOrder, moveWithin } from '@/lib/library/order';
import { getCoverArtUrl } from '@/components/ui/album-art';
import { useAudioStore } from '@/lib/stores/audio';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { isLikedSongsPlaylist } from '@/lib/playlists/liked';

// Opened rarely: fetched on first open instead of shipping with the page.
const PlaylistExportDialog = lazy(() => import('./export/playlist-export-dialog').then((m) => ({ default: m.PlaylistExportDialog })));
const PlaylistImportDialog = lazy(() => import('./import/playlist-import-dialog').then((m) => ({ default: m.PlaylistImportDialog })));
const SmartPlaylistEditor = lazy(() => import('./smart-playlist-editor').then((m) => ({ default: m.SmartPlaylistEditor })));

interface Playlist {
  id: string;
  name: string;
  description?: string | null;
  navidromeId?: string | null;
  songCount?: number | null;
  actualSongCount?: number | null;
  smartPlaylistCriteria?: unknown;
  createdAt: string;
  updatedAt: string;
}

type Kind = 'liked' | 'playlist' | 'smart' | 'set';
type Filter = 'all' | 'playlist' | 'smart' | 'set';
type Sort = 'recent' | 'name' | 'size' | 'custom';
type View = 'list' | 'grid';

const FIND_FROM = 8;
const PREFS_KEY = 'aidj-glass-library';
/** The order the old (desktop) list saves when you drag cards around. */
const CUSTOM_ORDER_KEY = 'playlist-order';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'playlist', label: 'Playlists' },
  { id: 'smart', label: 'Smart' },
  { id: 'set', label: 'Lab sets' },
];
const SORTS: { id: Sort; label: string }[] = [
  { id: 'recent', label: 'Recently updated' },
  { id: 'name', label: 'Name' },
  { id: 'size', label: 'Most songs' },
  { id: 'custom', label: 'Your order' },
];

function kindOf(p: Playlist): Kind {
  if (isLikedSongsPlaylist(p)) return 'liked';
  if (p.smartPlaylistCriteria) return 'smart';
  if (/^(lab set|live set)\b/i.test(p.name)) return 'set';
  return 'playlist';
}
const KIND_LABEL: Record<Kind, string> = { liked: 'Playlist', playlist: 'Playlist', smart: 'Smart', set: 'Lab set' };
const displayName = (p: Playlist) => (isLikedSongsPlaylist(p) ? 'Liked Songs' : p.name);
const countOf = (p: Playlist) => p.actualSongCount ?? p.songCount ?? 0;
const songsLabel = (n: number) => `${n} song${n === 1 ? '' : 's'}`;

function readPrefs(): { sort: Sort; view: View } {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      sort: SORTS.some((s) => s.id === v.sort) ? v.sort : 'recent',
      view: v.view === 'grid' ? 'grid' : 'list',
    };
  } catch {
    return { sort: 'recent', view: 'list' };
  }
}
function readCustomOrder(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(CUSTOM_ORDER_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

async function loadSongs(p: Playlist) {
  const { loadPlaylistIntoQueue } = await import('@/lib/utils/playlist-helpers');
  const songs = await loadPlaylistIntoQueue(p.id);
  if (songs.length === 0) throw new Error('This playlist is empty');
  return songs;
}

/** Cover tile: the Navidrome collage, or a tinted icon when there isn't one. */
function Cover({ p, className, iconClass = 'size-6' }: { p: Playlist; className?: string; iconClass?: string }) {
  const kind = kindOf(p);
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

function RoundButton({ label, onClick, children, pressed }: { label: string; onClick: () => void; children: ReactNode; pressed?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      className="glass-flat grid size-10 shrink-0 place-items-center rounded-full text-foreground [-webkit-tap-highlight-color:transparent]"
    >
      {children}
    </button>
  );
}

const subOf = (p: Playlist) => `${KIND_LABEL[kindOf(p)]} · ${songsLabel(countOf(p))}`;

/** Memoized so opening a sheet doesn't re-render every row. */
const PlaylistRow = memo(function PlaylistRow({ p, onMore, handle }: { p: Playlist; onMore: (p: Playlist) => void; handle?: ReactNode }) {
  return (
    <li className="flex items-center gap-1">
      <Link to="/playlists/$id" params={{ id: p.id }} className="flex min-w-0 flex-1 items-center gap-3 py-1.5 [-webkit-tap-highlight-color:transparent]">
        <Cover p={p} className="size-14 rounded-lg" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold">{displayName(p)}</span>
          <span className="mt-0.5 block truncate text-[13px] text-muted-foreground">{subOf(p)}</span>
        </span>
      </Link>
      <button
        type="button"
        aria-label={`More for ${displayName(p)}`}
        onClick={() => onMore(p)}
        className="-mr-2 grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground [-webkit-tap-highlight-color:transparent]"
      >
        <MoreHorizontal className="size-5" />
      </button>
      {handle}
    </li>
  );
});

/** "Your order": a row you drag by its grip (only the grip takes the touch, so the list still scrolls). */
function SortableRow({ p, onMore }: { p: Playlist; onMore: (p: Playlist) => void }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: p.id });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('relative', isDragging && 'z-10 rounded-xl bg-background/80 shadow-[0_12px_30px_rgb(0_0_0/0.45)] backdrop-blur')}
    >
      <PlaylistRow
        p={p}
        onMore={onMore}
        handle={
          <button
            type="button"
            ref={setActivatorNodeRef}
            aria-label={`Reorder ${displayName(p)}`}
            className="-mr-2 grid size-11 shrink-0 cursor-grab touch-none place-items-center rounded-full text-muted-foreground [-webkit-tap-highlight-color:transparent] active:cursor-grabbing"
            {...attributes}
            {...listeners}
          >
            <GripVertical className="size-5" />
          </button>
        }
      />
    </div>
  );
}

/** Recently Added's cover: a clock on a teal wash (it has no collage). */
function RecentCover({ className, iconClass = 'size-6' }: { className?: string; iconClass?: string }) {
  return (
    <span className={cn('grid shrink-0 place-items-center bg-[linear-gradient(135deg,oklch(0.55_0.16_165),oklch(0.45_0.2_250))] text-white', className)}>
      <Clock className={iconClass} />
    </span>
  );
}

/** A pin resolved for display: Recently Added, or a playlist (Liked Songs included). */
type PinItem = { key: PinKey; recent: true; name: string } | { key: PinKey; recent?: false; p: Playlist; name: string };

/** Pinned: a compact two-up tile, like Home's "Jump back in". */
function PinTile({ item }: { item: PinItem }) {
  const cls = 'glass-surface flex h-[54px] min-w-0 items-center gap-2.5 overflow-hidden rounded-[14px] pr-2.5 text-foreground [-webkit-tap-highlight-color:transparent]';
  return item.recent ? (
    <Link to="/playlists/recent" className={cls}>
      <RecentCover className="size-[54px]" iconClass="size-5" />
      <span className="line-clamp-2 text-[13px] font-semibold leading-[1.2]">{item.name}</span>
    </Link>
  ) : (
    <Link to="/playlists/$id" params={{ id: item.p.id }} className={cls}>
      <Cover p={item.p} className="size-[54px]" iconClass="size-5" />
      <span className="line-clamp-2 text-[13px] font-semibold leading-[1.2]">{item.name}</span>
    </Link>
  );
}

const PlaylistTile = memo(function PlaylistTile({ p }: { p: Playlist }) {
  return (
    <Link to="/playlists/$id" params={{ id: p.id }} className="block min-w-0 [-webkit-tap-highlight-color:transparent]">
      <Cover p={p} className="aspect-square w-full rounded-xl" iconClass="size-8" />
      <div className="mt-1.5 truncate text-[13px] font-semibold">{displayName(p)}</div>
      <div className="truncate text-xs text-muted-foreground">{songsLabel(countOf(p))}</div>
    </Link>
  );
});

/**
 * Glass UI: My Playlists as a library — pinned tiles up top (Liked Songs and Recently Added by
 * default; any playlist from its ⋯, reordered in the Pinned sheet), the newest albums as a strip,
 * filter chips by kind, sort + list/grid, each row's ⋯ opens one action sheet, and "+" holds
 * everything that makes a playlist (new, smart, import, sync).
 */
export function GlassPlaylistLibrary() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<Filter>('all');
  const [prefs, setPrefs] = useState<{ sort: Sort; view: View }>({ sort: 'recent', view: 'list' });
  const [query, setQuery] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [newName, setNewName] = useState('');
  const [smartOpen, setSmartOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [actionFor, setActionFor] = useState<Playlist | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [exportFor, setExportFor] = useState<Playlist | null>(null);
  const [pinsOpen, setPinsOpen] = useState(false);
  const pins = useLibraryPins();
  // "Your order" (shared with the desktop list's drag and drop), read after mount
  const [customOrder, setCustomOrder] = useState<string[]>([]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- one read after mount
  useEffect(() => setCustomOrder(readCustomOrder()), []);

  // Prefs live in localStorage, read after mount so hydration matches.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- one read after mount
  useEffect(() => setPrefs(readPrefs()), []);
  const savePrefs = (next: Partial<{ sort: Sort; view: View }>) => {
    setPrefs((p) => {
      const v = { ...p, ...next };
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(v));
      } catch {
        // private mode: keeps working for this visit
      }
      return v;
    });
  };

  const { data, isLoading, error } = useQuery({
    queryKey: ['playlists'],
    queryFn: async () => {
      const res = await fetch('/api/playlists/');
      if (!res.ok) throw new Error('Failed to fetch playlists');
      return (await res.json()).data as { playlists: Playlist[]; navidromeAvailable: boolean };
    },
  });
  const all = useMemo(() => data?.playlists ?? [], [data]);
  const navidromeAvailable = data?.navidromeAvailable ?? true;

  const liked = all.find((p) => kindOf(p) === 'liked');
  const keyOf = (p: Playlist): PinKey => (kindOf(p) === 'liked' ? 'liked' : playlistPin(p.id));
  const pinnedSet = useMemo(() => new Set(pins.pins), [pins.pins]);
  // Pins in your order; a pinned playlist that's gone (deleted elsewhere) just doesn't show
  const pinItems = useMemo(() => {
    const byId = new Map(all.map((p) => [p.id, p]));
    const out: PinItem[] = [];
    for (const key of pins.pins) {
      if (key === 'recent') out.push({ key, recent: true, name: 'Recently Added' });
      else {
        const p = key === 'liked' ? liked : byId.get(key.slice(3));
        if (p) out.push({ key, p, name: displayName(p) });
      }
    }
    return out;
  }, [all, liked, pins.pins]);

  // The newest albums, under the pins (the dashboard's old "Recently added" cards)
  const recentAlbumsQ = useQuery({
    queryKey: ['recently-added', 'albums'],
    queryFn: () => getRecentlyAddedAlbums(20),
    staleTime: 5 * 60 * 1000,
  });
  const recentAlbums: GlassAlbum[] = (recentAlbumsQ.data ?? []).slice(0, 12).map((a) => ({
    id: a.id,
    name: a.name,
    artist: a.albumArtist || a.artist || '',
    artistId: a.artistId,
  }));
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, playlist: 0, smart: 0, set: 0 };
    for (const p of all) {
      const k = kindOf(p);
      if (k === 'liked') continue;
      c.all += 1;
      c[k] += 1;
    }
    return c;
  }, [all]);

  const q = query.trim().toLowerCase();
  const shown = useMemo(() => {
    let list = all.filter((p) => {
      const k = kindOf(p);
      if (k === 'liked') return false;
      if (filter === 'all' && !q && pinnedSet.has(playlistPin(p.id))) return false;
      if (filter !== 'all' && k !== filter) return false;
      return !q || p.name.toLowerCase().includes(q);
    });
    if (prefs.sort === 'name') list = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    else if (prefs.sort === 'size') list = [...list].sort((a, b) => countOf(b) - countOf(a));
    else if (prefs.sort === 'recent') list = [...list].sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt));
    else {
      const rank = new Map(fullOrder(all.map((p) => p.id), customOrder).map((id, i) => [id, i]));
      list = [...list].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    }
    return list;
  }, [all, filter, q, prefs.sort, pinnedSet, customOrder]);
  const reorderable = prefs.sort === 'custom' && prefs.view === 'list' && !q;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const order = moveWithin(fullOrder(all.map((p) => p.id), customOrder), shown.map((p) => p.id), String(active.id), String(over.id));
    setCustomOrder(order);
    try {
      localStorage.setItem(CUSTOM_ORDER_KEY, JSON.stringify(order));
    } catch {
      // private mode: keeps working for this visit
    }
  };
  const plain = filter === 'all' && !q;
  const showLiked =
    !!liked && (filter === 'all' || filter === 'playlist') && (!q || 'liked songs'.includes(q)) && !(plain && pinnedSet.has('liked'));

  const sync = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/playlists/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || 'Failed to sync playlists');
      }
      return res.json();
    },
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: ['playlists'] });
      const s = d?.data?.summary;
      toast.success('Playlists synced', s ? { description: `Added ${s.added} · updated ${s.updated} · removed ${s.deleted}` } : undefined);
    },
    onError: (e: Error) => toast.error('Sync failed', { description: e.message }),
  });

  const create = useMutation({
    mutationFn: async (name: string) => {
      const res = await fetch('/api/playlists/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || err.error || 'Failed to create playlist');
      }
      return (await res.json()).data as Playlist;
    },
    onSuccess: (p) => {
      queryClient.invalidateQueries({ queryKey: ['playlists'] });
      closeNew();
      toast.success(`Created ${p.name}`);
      void navigate({ to: '/playlists/$id', params: { id: p.id } });
    },
    onError: (e: Error) => toast.error('Couldn’t create the playlist', { description: e.message }),
  });

  const remove = useMutation({
    mutationFn: async (p: Playlist) => {
      const res = await fetch(`/api/playlists/${p.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || 'Failed to delete playlist');
      }
    },
    onSuccess: (_d, p) => {
      queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(`Deleted ${displayName(p)}`);
      closeActions();
    },
    onError: (e: Error) => toast.error('Couldn’t delete the playlist', { description: e.message }),
  });

  const closeNew = () => {
    setNewOpen(false);
    setNaming(false);
    setNewName('');
  };
  const closeActions = () => {
    setActionFor(null);
    setConfirmDelete(false);
  };

  // Every action loads the songs first (full metadata from Navidrome).
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, p: Playlist, fn: (songs: Awaited<ReturnType<typeof loadSongs>>) => void) => {
    setBusy(key);
    try {
      fn(await loadSongs(p));
      closeActions();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to load playlist');
    } finally {
      setBusy(null);
    }
  };
  const playNow = (p: Playlist) =>
    run('play', p, (songs) => {
      const s = useAudioStore.getState();
      s.setPlaylist(songs);
      s.playSong(songs[0].id, songs);
      s.setIsPlaying(true);
      toast.success(`Playing ${displayName(p)}`, { description: songsLabel(songs.length) });
    });
  const shufflePlay = (p: Playlist) =>
    run('shuffle', p, (songs) => {
      useAudioStore.getState().playShuffled(songs);
      toast.success(`Shuffling ${displayName(p)}`);
    });
  const enqueue = (p: Playlist, where: 'next' | 'end') =>
    run(where, p, (songs) => {
      const s = useAudioStore.getState();
      s.setAIUserActionInProgress(true);
      if (where === 'next') s.addToQueueNext(songs);
      else s.addToQueueEnd(songs);
      setTimeout(() => useAudioStore.getState().setAIUserActionInProgress(false), 2000);
      toast.success(where === 'next' ? `${songsLabel(songs.length)} play next` : `${songsLabel(songs.length)} added to the queue`, {
        description: displayName(p),
      });
    });

  const grid = prefs.view === 'grid';
  const items = useMemo(() => (showLiked && liked ? [liked, ...shown] : shown), [showLiked, liked, shown]);
  /** A row action's icon, or a spinner while that action loads the songs. */
  const busyIcon = (key: string, Icon: ComponentType<{ className?: string }>) =>
    busy === key ? <Loader2 className="size-5 animate-spin" /> : <Icon className="size-5" />;

  return (
    <GlassPage className="pb-28">
      <GlassColumn>
        <div className="flex items-center justify-between gap-3">
          <h1 className="font-display text-[26px] font-extrabold leading-8 tracking-[-0.03em]">Playlists</h1>
          <div className="flex items-center gap-2">
            {all.length >= FIND_FROM && (
              <RoundButton label="Find a playlist" pressed={findOpen} onClick={() => { setFindOpen((o) => !o); setQuery(''); }}>
                {findOpen ? <X className="size-[18px]" /> : <Search className="size-[18px]" />}
              </RoundButton>
            )}
            <RoundButton label="New playlist" onClick={() => setNewOpen(true)}>
              <Plus className="size-5" />
            </RoundButton>
          </div>
        </div>

        {findOpen && (
          <label className="glass-flat mt-3 flex h-11 items-center gap-2 rounded-xl px-3 text-muted-foreground">
            <Search className="size-4 shrink-0" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find in playlists"
              aria-label="Find in playlists"
              className="min-w-0 flex-1 bg-transparent text-[15px] font-semibold text-foreground outline-none placeholder:text-foreground/70"
            />
          </label>
        )}

        {plain && pinItems.length > 0 && (
          <section aria-label="Pinned" className="mt-3">
            <GlassSectionHead
              title="Pinned"
              action={
                <button type="button" onClick={() => setPinsOpen(true)} className="text-[13px] font-semibold text-primary">
                  Edit
                </button>
              }
            />
            <div className="mt-2 grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-2.5">
              {pinItems.map((item) => <PinTile key={item.key} item={item} />)}
            </div>
          </section>
        )}
        {plain && pinItems.length === 0 && (
          <button type="button" onClick={() => setPinsOpen(true)} className="mt-3 flex items-center gap-1.5 text-[13px] font-semibold text-primary">
            <Pin className="size-4" /> Pin playlists to the top
          </button>
        )}

        {plain && recentAlbums.length > 0 && (
          <section className="mt-5 space-y-2">
            <GlassSectionHead
              title="New in your library"
              action={
                <Link to="/playlists/recent" className="text-[13px] font-semibold text-primary">
                  See all
                </Link>
              }
            />
            <GlassAlbums albums={recentAlbums} layout="strip" onOpen={() => {}} />
          </section>
        )}

        <div role="tablist" aria-label="Show" className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {FILTERS.filter((f) => f.id === 'all' || counts[f.id] > 0).map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={cn(
                'h-9 shrink-0 rounded-full px-4 text-sm font-semibold [-webkit-tap-highlight-color:transparent]',
                filter === f.id ? 'border border-foreground bg-foreground text-background' : 'glass-surface text-foreground',
              )}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="mt-3 flex items-center justify-between">
          <button
            type="button"
            onClick={() => setSortOpen(true)}
            className="-ml-1 flex h-9 items-center gap-1.5 rounded-full px-1 text-[13px] font-semibold [-webkit-tap-highlight-color:transparent]"
          >
            <ArrowUpDown className="size-4" />
            {SORTS.find((s) => s.id === prefs.sort)?.label}
          </button>
          {prefs.sort === 'custom' && (
            <span className="ml-auto mr-1 text-xs text-muted-foreground">{grid ? 'Switch to list to reorder' : q ? 'Clear the search to reorder' : 'Drag ⠿ to reorder'}</span>
          )}
          <button
            type="button"
            aria-label={grid ? 'Show as a list' : 'Show as a grid'}
            onClick={() => savePrefs({ view: grid ? 'list' : 'grid' })}
            className="grid size-9 place-items-center rounded-full text-muted-foreground [-webkit-tap-highlight-color:transparent]"
          >
            {grid ? <List className="size-5" /> : <LayoutGrid className="size-[18px]" />}
          </button>
        </div>

        {!navidromeAvailable && (
          <div className="glass-surface mt-2 flex items-center gap-2 rounded-2xl px-3.5 py-2.5 text-[13px] text-muted-foreground">
            <WifiOff className="size-4 shrink-0" /> Music server offline · showing saved playlists
          </div>
        )}

        {isLoading && (
          <div className="mt-2 space-y-2">
            {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-16 animate-pulse rounded-2xl bg-foreground/5" />)}
          </div>
        )}
        {error != null && <p className="py-10 text-center text-sm text-destructive">Couldn’t load your playlists.</p>}

        {!isLoading && error == null && items.length === 0 && (
          <div className="py-14 text-center">
            <ListMusic className="mx-auto mb-3 size-10 text-muted-foreground" />
            <p className="font-display text-lg font-bold">{q ? 'Nothing matches' : 'No playlists yet'}</p>
            {!q && <p className="mt-1 text-sm text-muted-foreground">Tap + to make one, import, or sync from Navidrome.</p>}
          </div>
        )}

        {grid ? (
          <div className="mt-1 grid grid-cols-3 gap-x-3 gap-y-4">
            {items.map((p) => <PlaylistTile key={p.id} p={p} />)}
          </div>
        ) : (
          <ul className="mt-1">
            {showLiked && liked && <PlaylistRow p={liked} onMore={setActionFor} />}
            {reorderable ? (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={shown.map((p) => p.id)} strategy={verticalListSortingStrategy}>
                  {shown.map((p) => <SortableRow key={p.id} p={p} onMore={setActionFor} />)}
                </SortableContext>
              </DndContext>
            ) : (
              shown.map((p) => <PlaylistRow key={p.id} p={p} onMore={setActionFor} />)
            )}
          </ul>
        )}
      </GlassColumn>

      {/* Sort */}
      <GlassSheet open={sortOpen} onOpenChange={setSortOpen} title="Sort by" description="Choose how playlists are ordered">
        {SORTS.map((s) => (
          <SheetRow
            key={s.id}
            icon={<ArrowUpDown className="size-5" />}
            title={s.label}
            sub={s.id === 'custom' ? 'Drag the ⠿ grip on a row to move it' : undefined}
            active={prefs.sort === s.id}
            tone="primary"
            trailing={prefs.sort === s.id ? <Check className="size-5 text-primary" /> : undefined}
            onClick={() => {
              savePrefs({ sort: s.id });
              setSortOpen(false);
            }}
          />
        ))}
      </GlassSheet>

      {/* New */}
      <GlassSheet open={newOpen} onOpenChange={(o) => (o ? setNewOpen(true) : closeNew())} title="New" description="Make, import or sync playlists">
        {naming ? (
          <form
            className="flex items-center gap-2 px-1 py-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (newName.trim()) create.mutate(newName.trim());
            }}
          >
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Playlist name"
              aria-label="New playlist name"
              className="glass-flat h-11 min-w-0 flex-1 rounded-full px-4 text-[15px] outline-none placeholder:text-muted-foreground"
            />
            <button
              type="submit"
              disabled={!newName.trim() || create.isPending}
              className="flex h-11 shrink-0 items-center rounded-full bg-primary px-4 text-[14px] font-semibold text-primary-foreground disabled:opacity-50"
            >
              {create.isPending ? <Loader2 className="size-4 animate-spin" /> : 'Create'}
            </button>
          </form>
        ) : (
          <SheetRow icon={<Plus className="size-5" />} title="Playlist" sub="Name it, then add songs" tone="primary" active onClick={() => setNaming(true)} />
        )}
        <SheetRow
          icon={<Sparkles className="size-5" />}
          title="Smart playlist"
          sub="Fills itself from rules: genre, year, rating…"
          onClick={() => {
            closeNew();
            setSmartOpen(true);
          }}
        />
        <SheetLabel>BRING IN</SheetLabel>
        <SheetRow
          icon={<Upload className="size-5" />}
          title="Import"
          sub="Spotify / Exportify CSV, M3U…"
          onClick={() => {
            closeNew();
            setImportOpen(true);
          }}
        />
        <SheetRow
          icon={<RefreshCw className={cn('size-5', sync.isPending && 'animate-spin')} />}
          title={sync.isPending ? 'Syncing…' : 'Sync from Navidrome'}
          sub="Pull playlists made in other apps"
          disabled={sync.isPending || !navidromeAvailable}
          onClick={() => sync.mutate()}
        />
      </GlassSheet>

      {/* Row actions */}
      <GlassSheet
        open={!!actionFor}
        onOpenChange={(o) => !o && closeActions()}
        title={actionFor ? displayName(actionFor) : ''}
        subtitle={actionFor ? subOf(actionFor) : undefined}
        description="Playlist actions"
      >
        {actionFor && (
          <>
            <SheetRow icon={busyIcon('play', Play)} title="Play" disabled={!!busy} onClick={() => playNow(actionFor)} />
            <SheetRow icon={busyIcon('shuffle', Shuffle)} title="Shuffle" disabled={!!busy} onClick={() => shufflePlay(actionFor)} />
            <SheetRow icon={busyIcon('next', ListPlus)} title="Play next" disabled={!!busy} onClick={() => enqueue(actionFor, 'next')} />
            <SheetRow icon={busyIcon('end', ListMusic)} title="Add to queue" disabled={!!busy} onClick={() => enqueue(actionFor, 'end')} />
            {pinnedSet.has(keyOf(actionFor)) ? (
              <SheetRow
                icon={<PinOff className="size-5" />}
                title="Unpin"
                sub="Take it off the top of Library"
                onClick={() => {
                  pins.toggle(keyOf(actionFor));
                  closeActions();
                }}
              />
            ) : (
              <SheetRow
                icon={<Pin className="size-5" />}
                title="Pin to top"
                sub={pins.full ? `Up to ${MAX_PINS} pins: unpin one first` : 'Keep it at the top of Library'}
                disabled={pins.full}
                onClick={() => {
                  pins.toggle(keyOf(actionFor));
                  closeActions();
                  toast.success(`Pinned ${displayName(actionFor)}`);
                }}
              />
            )}
            <SheetRow
              icon={<Download className="size-5" />}
              title="Export"
              sub="CSV, M3U or JSON"
              onClick={() => {
                setExportFor(actionFor);
                closeActions();
              }}
            />
            {kindOf(actionFor) !== 'liked' && (
              <SheetRow
                icon={remove.isPending ? <Loader2 className="size-5 animate-spin" /> : <Trash2 className="size-5" />}
                title={confirmDelete ? 'Tap again to delete' : 'Delete playlist'}
                sub={confirmDelete ? 'This can’t be undone' : undefined}
                disabled={remove.isPending}
                onClick={() => (confirmDelete ? remove.mutate(actionFor) : setConfirmDelete(true))}
                tone="destructive"
                active={confirmDelete}
              />
            )}
          </>
        )}
      </GlassSheet>

      {/* Pinned: order and unpin; Liked Songs and Recently Added can come back from here */}
      <GlassSheet open={pinsOpen} onOpenChange={setPinsOpen} title="Pinned" description="Reorder or unpin what sits at the top of Library">
        {pinItems.length === 0 && <p className="px-2 py-3 text-[13px] text-muted-foreground">Nothing pinned. Pin a playlist from its ⋯ menu, or add one below.</p>}
        {pinItems.map((item, i) => (
          <div key={item.key} className="flex min-h-14 items-center gap-2 px-2 py-1">
            {item.recent ? <RecentCover className="size-10 rounded-xl" iconClass="size-5" /> : <Cover p={item.p} className="size-10 rounded-xl" iconClass="size-5" />}
            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{item.name}</span>
            <button
              type="button"
              aria-label={`Move ${item.name} up`}
              disabled={i === 0}
              onClick={() => pins.move(item.key, -1)}
              className="grid size-10 place-items-center rounded-full text-foreground/80 disabled:opacity-30"
            >
              <ArrowUp className="size-5" />
            </button>
            <button
              type="button"
              aria-label={`Move ${item.name} down`}
              disabled={i === pinItems.length - 1}
              onClick={() => pins.move(item.key, 1)}
              className="grid size-10 place-items-center rounded-full text-foreground/80 disabled:opacity-30"
            >
              <ArrowDown className="size-5" />
            </button>
            <button
              type="button"
              aria-label={`Unpin ${item.name}`}
              onClick={() => pins.toggle(item.key)}
              className="grid size-10 place-items-center rounded-full text-muted-foreground"
            >
              <X className="size-5" />
            </button>
          </div>
        ))}
        {(!pinnedSet.has('recent') || (liked && !pinnedSet.has('liked'))) && <SheetLabel>ADD</SheetLabel>}
        {!pinnedSet.has('recent') && (
          <SheetRow icon={<Clock className="size-5" />} title="Recently Added" sub="The newest songs in your library" disabled={pins.full} onClick={() => pins.toggle('recent')} />
        )}
        {liked && !pinnedSet.has('liked') && (
          <SheetRow icon={<Heart className="size-5" />} title="Liked Songs" disabled={pins.full} onClick={() => pins.toggle('liked')} />
        )}
        <p className="px-2 pt-2 text-xs text-muted-foreground">Pin any playlist from its ⋯ menu · up to {MAX_PINS} · saved on this device</p>
      </GlassSheet>

      <Suspense fallback={null}>
        {smartOpen && <SmartPlaylistEditor open onOpenChange={setSmartOpen} trigger={<span hidden />} />}
        {importOpen && (
          <PlaylistImportDialog
            open
            onOpenChange={setImportOpen}
            onSuccess={() => {
              queryClient.invalidateQueries({ queryKey: ['playlists'] });
              toast.success('Playlist imported');
            }}
          />
        )}
        {exportFor && (
          <PlaylistExportDialog open onOpenChange={(o) => !o && setExportFor(null)} playlistId={exportFor.id} playlistName={exportFor.name} />
        )}
      </Suspense>
    </GlassPage>
  );
}
