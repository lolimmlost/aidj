import React, { useState, useCallback, memo, useEffect } from 'react';
import { PlayerPreferencesSync } from './PlayerPreferencesSync';
import { DemoPlayerDefaults } from '@/components/demo/DemoPlayerDefaults';
import { Link, useRouterState, useNavigate } from '@tanstack/react-router';
import {
  Home,
  Search,
  Music,
  ListMusic,
  Radio,
  Download,
  Settings,
  Heart,

  Plus,
  ChevronRight,
  Disc3,
  Sparkles,
  BarChart3,
  Clock,
  TrendingUp,
  RefreshCw,
  ListPlus,
  Play,
  User,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Shield,
  ChevronUp,
  ListTodo,
} from 'lucide-react';
import authClient from '@/lib/auth/auth-client';
import { signOutAndClear } from '@/lib/auth/sign-out';
import { MusicTasteDebugPanel } from '@/components/debug/MusicTasteDebugPanel';
import { ThemeToggle } from '~/components/theme-toggle';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useAudioStore } from '@/lib/stores/audio';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PlayerBar } from './PlayerBar';
import { createPlayerRevealWatcher } from './player-reveal';
import { QueuePanel } from '@/components/ui/queue-panel';
import { checkPreviousLabPage } from '@/lib/dj-lab/log';
import { MobileNav } from '@/components/ui/mobile-nav';
import { MobileTabBar } from './MobileTabBar';
import { toast } from '@/lib/toast';
import { useDeferredRender } from '@/lib/utils/lazy-components';
import { getArtistGradient, getArtistInitials } from '@/lib/utils/artist-avatar';
import { useDebugTapToggle } from '@/lib/hooks/useDebugTapToggle';
import { useGlassUi } from '@/lib/hooks/useGlassUi';
import { useDismissKeyboardOnDrag } from '@/lib/hooks/useDismissKeyboardOnDrag';
import { GlassBackdropWide } from '@/components/glass/GlassBackdrop';
import { isLikedSongsPlaylist } from '@/lib/playlists/liked';
import { AppFooterLinks } from '@/components/app-footer-links';

// Helper to get cover art URL from Navidrome
const getCoverArtUrl = (albumId: string | undefined, size: number = 300) => {
  if (!albumId) return null;
  return `/api/navidrome/rest/getCoverArt?id=${albumId}&size=${size}`;
};

// Sidebar Album Art component with auto-fetch for albumId
const SidebarAlbumArt = ({
  albumId,
  songId,
  artist,
  isPlaying = false,
}: {
  albumId?: string;
  songId?: string;
  artist?: string;
  isPlaying?: boolean;
}) => {
  const [imgError, setImgError] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [resolvedAlbumId, setResolvedAlbumId] = useState<string | null>(albumId || null);

  // Fetch albumId from Navidrome if not provided but songId is available
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (albumId) {
      setResolvedAlbumId(albumId);
      return;
    }

    if (!songId) {
      setResolvedAlbumId(null);
      return;
    }

    // Fetch song metadata to get albumId
    const fetchAlbumId = async () => {
      try {
        const response = await fetch(`/api/navidrome/rest/getSong?id=${songId}&f=json`);
        if (response.ok) {
          const data = await response.json();
          const song = data['subsonic-response']?.song;
          if (song?.albumId) {
            setResolvedAlbumId(song.albumId);
          }
        }
      } catch (error) {
        console.error('Failed to fetch album ID:', error);
      }
    };

    fetchAlbumId();
  }, [albumId, songId]);

  // Reset states when albumId changes
  useEffect(() => {
    setImgError(false);
    setImgLoaded(false);
  }, [resolvedAlbumId]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const coverUrl = getCoverArtUrl(resolvedAlbumId || undefined, 300);
  const initials = artist?.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase() || '♪';

  return (
    <div className="aspect-square rounded-xl bg-gradient-to-br from-primary/20 via-purple-500/20 to-pink-500/20 flex items-center justify-center relative overflow-hidden shadow-lg">
      {coverUrl && !imgError ? (
        <>
          <img
            src={coverUrl}
            alt="Album cover"
            className={cn(
              'w-full h-full object-cover transition-opacity duration-300',
              imgLoaded ? 'opacity-100' : 'opacity-0'
            )}
            onLoad={() => setImgLoaded(true)}
            onError={() => setImgError(true)}
          />
          {!imgLoaded && (
            <div className="absolute inset-0 flex items-center justify-center">
              <Music className="h-12 w-12 text-primary/40 animate-pulse" />
            </div>
          )}
        </>
      ) : (
        <span className="font-bold text-5xl text-primary/40">
          {initials}
        </span>
      )}
      {isPlaying && (
        <>
          <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent" />
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2">
            <span className="audio-wave !h-5">
              <span className="audio-wave-bar !w-1 !bg-primary" />
              <span className="audio-wave-bar !w-1 !bg-primary" />
              <span className="audio-wave-bar !w-1 !bg-primary" />
              <span className="audio-wave-bar !w-1 !bg-primary" />
            </span>
          </div>
        </>
      )}
    </div>
  );
};

/** Small circular artist avatar for sidebar — uses saved image (Deezer/Aurral) or gradient.
 *  Skips Navidrome getCoverArt for artists because it returns a grey star placeholder
 *  for missing art (never 404s), which looks worse than gradient initials. */
const SidebarArtistAvatar = ({ name, metadataImageUrl }: { name: string; metadataImageUrl?: string }) => {
  const [metadataError, setMetadataError] = useState(false);

  if (metadataImageUrl && !metadataError) {
    return (
      <img
        src={metadataImageUrl}
        alt={name}
        className="w-10 h-10 rounded-full object-cover flex-shrink-0"
        onError={() => setMetadataError(true)}
      />
    );
  }

  // Gradient fallback
  return (
    <div className={cn("w-10 h-10 rounded-full bg-gradient-to-br flex items-center justify-center flex-shrink-0", getArtistGradient(name))}>
      <span className="text-xs font-bold text-white/90">{getArtistInitials(name)}</span>
    </div>
  );
};

/** Small rounded album art for sidebar song rows — tries album art, then gradient */
const SidebarSongArt = ({ albumId, songId, artist }: { albumId?: string; songId?: string; artist?: string }) => {
  const [error, setError] = useState(false);
  const artId = albumId || songId;

  if (artId && !error) {
    return (
      <img
        src={`/api/navidrome/rest/getCoverArt?id=${artId}&size=80`}
        alt="Album art"
        className="w-10 h-10 rounded-md object-cover flex-shrink-0"
        onError={() => setError(true)}
      />
    );
  }

  return (
    <div className={cn("w-10 h-10 rounded-md bg-gradient-to-br flex items-center justify-center flex-shrink-0", getArtistGradient(artist || 'Unknown'))}>
      <span className="text-xs font-bold text-white/90">{getArtistInitials(artist || '?')}</span>
    </div>
  );
};

interface AppLayoutProps {
  children: React.ReactNode;
}

/**
 * Main application layout with three-column design
 * Inspired by modern music players like Spotify, Melo, Playcloud
 *
 * Layout:
 * - Left sidebar: Navigation + Playlists (~220px)
 * - Center: Main content (flexible)
 * - Right sidebar: Now Playing + Recommendations (~280px)
 * - Bottom: Fixed audio player bar
 */
export function AppLayout({ children }: AppLayoutProps) {
  // narrow selectors: the shell must not re-render on every playback tick
  const hasActiveSong = useAudioStore((s) => s.playlist.length > 0 && s.currentSongIndex >= 0);
  // the Transition Lab plays through its own engine and pauses this player: the player bar and the
  // queue button would only cover the Lab's controls there (the bar stays mounted, hidden)
  const onLab = useRouterState({ select: (s) => s.location.pathname.startsWith('/dj/lab') });
  // ⌄ on the player bar hides it (still mounted, still playing); a small pill brings it back, and so
  // does the user starting a new song. Not every isPlaying flip: automatic restarts (recovery, the
  // Transition Lab handing the audio back and forth) kept un-minimizing it (#438).
  const [playerCollapsed, setPlayerCollapsed] = useState(false);
  const glass = useGlassUi();
  // Dragging the page lowers the phone keyboard (Safari keeps it up while you scroll results).
  useDismissKeyboardOnDrag();
  useEffect(() => useAudioStore.subscribe(createPlayerRevealWatcher(() => setPlayerCollapsed(false))), []);
  const showPlayer = hasActiveSong && !onLab && !playerCollapsed;
  // Publishes the player's real height as --mini-player-h on <html> so the
  // content above it (and fixed things like the A–Z rail) can clear it.
  const measureMiniPlayer = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty('--mini-player-h', `${el.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--mini-player-h');
    };
  }, []);
  const showPlayerPill = hasActiveSong && !onLab && playerCollapsed;
  const currentSong = useAudioStore((s) => (s.currentSongIndex >= 0 ? s.playlist[s.currentSongIndex] : undefined));
  // a Transition Lab set that died mid-set (iOS kills a page that runs out of memory) is reported
  // however the app reopens, not only when the Lab does
  useEffect(() => checkPreviousLabPage(), []);

  // Debug panel state with localStorage persistence
  const [showDebugPanel, setShowDebugPanel] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('music-taste-debug-panel') === 'true';
    }
    return false;
  });

  // Persist debug panel visibility to localStorage
  useEffect(() => {
    localStorage.setItem('music-taste-debug-panel', showDebugPanel.toString());
  }, [showDebugPanel]);

  // Keyboard shortcut: Ctrl+Shift+D to toggle debug panel
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'D') {
        e.preventDefault();
        setShowDebugPanel((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <div className={cn("h-[100dvh] flex flex-col overflow-hidden bg-background", glass && "relative isolate")}>
      <PlayerPreferencesSync />
      <DemoPlayerDefaults />
      {/* Glass design, iPad and up: one cover-tinted glow behind everything (isolate keeps it above the page background) */}
      {glass && <GlassBackdropWide />}
      {/* Mobile Navigation - Only visible below md breakpoint */}
      <MobileNav />

      {/* Main content area with sidebars.
           Bottom padding reserves space so the fixed PlayerBar doesn't
           overlap sidebar bottom sections or the last playlist rows.
           Mobile player is taller (~104px) than desktop (h-20 = 80px). */}
      <div className={cn(
        "flex-1 flex overflow-hidden",
        // the mini player's measured height (--mini-player-h, below): it
        // grows with the glass card's progress row, so a fixed pb cut the
        // last rows off under it
        showPlayer && (glass ? "pb-[var(--mini-player-h,7rem)] md:pb-[6.5rem]" : "pb-[var(--mini-player-h,7rem)] md:pb-20"),
        showPlayerPill && "pb-14"
      )}>
        {/* Left Sidebar - Navigation & Playlists */}
        <LeftSidebar />

        {/* Center - Main Content */}
        <main className="flex-1 overflow-hidden [view-transition-name:app-main]">
          {/* the page scroller: the router resets it to the top on each new page and restores it on back/forward */}
          <ScrollArea className="h-full" viewportProps={{ 'data-scroll-restoration-id': 'app-main' }}>
            <div className="min-h-full pb-6">
              {children}
            </div>
          </ScrollArea>
        </main>

        {/* Right Sidebar - Now Playing & Recommendations */}
        <RightSidebar />
      </div>

      {/* Mobile bottom tab bar (#283) - in flow, so content shrinks above it */}
      <MobileTabBar />

      {/* Bottom Player Bar - fixed to the viewport bottom on desktop; on mobile it
         sits on top of the tab bar (--mobile-tabbar-offset, see MobileTabBar). */}
      {/* CRITICAL: Always render PlayerBar to preserve audio elements across state changes.
         Unmounting destroys <audio> elements and kills playback. Hide visually instead. */}
      <div ref={measureMiniPlayer} className={cn(
        "fixed bottom-[var(--mobile-tabbar-offset,0px)] md:bottom-0 left-0 right-0 z-50",
        // glass UI: the mobile bar is a floating frosted card, so no strip behind it; on wider
        // screens the whole bar floats as a glass card above the window edge
        glass
          ? "player-dock-glass md:bottom-3 md:left-3 md:right-3 md:overflow-hidden md:rounded-[26px]"
          : "border-t bg-background/95 backdrop-blur-xl",
        // Own view-transition layer so page snapshots don't paint over the bar.
        // A view-transition-name also makes the element a backdrop root, which
        // would stop the glass card inside from blurring the page behind it, so
        // in glass mode phones name the card itself (PlayerBar) instead.
        glass ? "md:[view-transition-name:player-bar]" : "[view-transition-name:player-bar]",
        !showPlayer && "hidden"
      )}>
        <PlayerBar onCollapse={() => setPlayerCollapsed(true)} />
      </div>
      {showPlayerPill && (
        <Button
          variant="secondary"
          size="sm"
          className="fixed bottom-[calc(var(--mobile-tabbar-offset,0px)+0.75rem)] right-3 z-50 h-9 max-w-[60vw] gap-1.5 rounded-full border shadow-lg md:bottom-4 md:right-4"
          onClick={() => setPlayerCollapsed(false)}
          aria-label="Show the player"
        >
          <ChevronUp className="h-4 w-4 shrink-0" />
          <span className="truncate text-xs">{currentSong?.name || currentSong?.title}</span>
        </Button>
      )}

      {/* Queue Panel - Slide-out drawer */}
      {!onLab && <QueuePanel />}

      {/* Music Taste Debug Panel - Toggle with Ctrl+Shift+D */}
      {showDebugPanel && (
        <MusicTasteDebugPanel onClose={() => setShowDebugPanel(false)} />
      )}
    </div>
  );
}

/**
 * Left Sidebar Component
 * Contains: Logo, Navigation, Your Music section, Playlists
 */
function LeftSidebar() {
  const glass = useGlassUi();
  const routerState = useRouterState();
  const currentPath = routerState.location.pathname;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [isSyncingLiked, setIsSyncingLiked] = useState(false);
  const { data: session } = authClient.useSession();
  const isAdmin = session?.user?.role === 'admin';
  // DS rule: vinyl-disc icon spins when audio is playing. The sidebar's brand
  // mark is the most visible Disc3 in the app — wire its spin to playback.
  const isAudioPlaying = useAudioStore((s) => s.isPlaying);
  // Tap the brand mark 5× rapidly to toggle on-device debug logging (PWA-safe).
  const debugTap = useDebugTapToggle();

  // Sidebar collapsed state with localStorage persistence
  const [isCollapsed, setIsCollapsed] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('aidj-sidebar-collapsed') === 'true';
    }
    return false;
  });
  useEffect(() => {
    localStorage.setItem('aidj-sidebar-collapsed', isCollapsed.toString());
  }, [isCollapsed]);

  // Keyboard shortcut: Ctrl+B to toggle sidebar
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === 'b') {
        e.preventDefault();
        setIsCollapsed((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Fetch user playlists
  const { data: playlistsData } = useQuery({
    queryKey: ['playlists'],
    queryFn: async () => {
      const response = await fetch('/api/playlists');
      if (!response.ok) return { playlists: [] };
      const json = await response.json();
      return json.data || { playlists: [] };
    },
  });

  const playlists = playlistsData?.playlists || [];

  // Find the Liked Songs playlist
  const likedSongsPlaylist = playlists.find(
    (p: { name: string; isLikedSongs?: boolean }) => isLikedSongsPlaylist(p)
  );

  // Sync Liked Songs from Navidrome
  const handleSyncLikedSongs = useCallback(async () => {
    setIsSyncingLiked(true);
    try {
      const response = await fetch('/api/playlists/liked-songs/sync', {
        method: 'POST',
      });
      if (!response.ok) throw new Error('Sync failed');
      const data = await response.json();
      toast.success(`Synced ${data.data?.songCount || 0} liked songs`);
      // Refresh playlists and feedback (heart icons) so unlikes propagate
      queryClient.invalidateQueries({ queryKey: ['playlists'] });
      queryClient.invalidateQueries({ queryKey: ['feedback'] });
      // Navigate to the liked songs playlist if it exists
      if (data.data?.playlist?.id) {
        navigate({ to: `/playlists/${data.data.playlist.id}` });
      }
    } catch (error) {
      toast.error('Failed to sync liked songs');
      console.error(error);
    } finally {
      setIsSyncingLiked(false);
    }
  }, [queryClient, navigate]);

  return (
    <aside className={cn(
      // relative z-[1]: <main> is named for view transitions, which makes it a
      // stacking context, so a page's fixed backdrop (album/search) would
      // paint over this translucent sidebar. Keep the sidebars above it.
      "relative z-[1] hidden md:flex flex-col flex-shrink-0 overflow-hidden transition-all duration-300 ease-in-out",
      // glass design: a floating frosted panel instead of a ruled column
      glass ? "glass-surface my-3 ml-3 rounded-[26px]" : "border-r bg-card/30",
      isCollapsed ? "w-14" : "w-56"
    )}>
      {/* Logo + Collapse Toggle */}
      <div className={cn(
        "h-16 flex items-center border-b",
        isCollapsed ? "justify-center px-2" : "justify-between px-5"
      )}>
        {!isCollapsed && (
          <Link to="/dashboard" className="flex items-center gap-2 group" onClick={debugTap}>
            <div className="p-1.5 rounded-lg bg-primary/10 group-hover:bg-primary/20 transition-colors">
              <Disc3 className={cn('h-5 w-5 text-primary', isAudioPlaying && 'animate-spin-slow')} />
            </div>
            {/* Brand wordmark: Unbounded weight 900 for "AI" (wide geometric,
                rave-flyer feel), Syne italic 800 for "DJ" (off-axis accent). */}
            <span className="text-lg leading-none">
              <span className="font-brand font-black tracking-[-0.045em]">AI</span>
              <span className="font-accent font-extrabold italic">DJ</span>
            </span>
          </Link>
        )}
        <button
          onClick={() => setIsCollapsed((prev) => !prev)}
          className="p-1.5 rounded-md text-muted-foreground hover:bg-accent/50 hover:text-foreground transition-colors"
          title={isCollapsed ? 'Expand sidebar (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
        >
          {isCollapsed ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>
      </div>

      <ScrollArea className="flex-1">
        <div className="p-3 space-y-6">
          {/* Main Navigation */}
          <nav className="space-y-1">
            <NavItem
              to="/dashboard"
              icon={<Home className="h-4 w-4" />}
              label="Home"
              active={currentPath === '/dashboard' || currentPath === '/dashboard/'}
              collapsed={isCollapsed}
            />
            <NavItem
              to="/dashboard/discover"
              icon={<Sparkles className="h-4 w-4" />}
              label="Discover"
              active={currentPath.includes('/dashboard/discover')}
              collapsed={isCollapsed}
            />
            <NavItem
              to="/library/search"
              icon={<Search className="h-4 w-4" />}
              label="Search"
              active={currentPath.includes('/library/search')}
              collapsed={isCollapsed}
            />
            <NavItem
              to="/library/artists"
              icon={<Music className="h-4 w-4" />}
              label="Artists"
              active={currentPath.includes('/library/artists')}
              collapsed={isCollapsed}
            />
            <NavItem
              to="/dj"
              icon={<Radio className="h-4 w-4" />}
              label="DJ Mode"
              active={currentPath.startsWith('/dj')}
              collapsed={isCollapsed}
            />
          </nav>

          {/* Library Section */}
          <div>
            {!isCollapsed && (
              <h3 className="px-3 mb-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Library
              </h3>
            )}
            <nav className="space-y-1">
              <NavItem
                to="/playlists"
                icon={<ListMusic className="h-4 w-4" />}
                label="Playlists"
                active={currentPath === '/playlists'}
                collapsed={isCollapsed}
              />
              {/* Liked Songs - navigates to playlist or syncs if not exists */}
              {likedSongsPlaylist ? (
                <Link
                  to="/playlists/$id"
                  params={{ id: likedSongsPlaylist.id }}
                  title={isCollapsed ? 'Liked Songs' : undefined}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2 text-sm rounded-md transition-colors",
                    isCollapsed && "justify-center px-0",
                    currentPath === `/playlists/${likedSongsPlaylist.id}`
                      ? "bg-primary/10 text-primary font-medium"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                  )}
                >
                  <Heart className="h-4 w-4 fill-current text-red-500" />
                  {!isCollapsed && (
                    <>
                      <span>Liked Songs</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-5 w-5 p-0 ml-auto hover:bg-primary/10"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          handleSyncLikedSongs();
                        }}
                        disabled={isSyncingLiked}
                      >
                        <RefreshCw className={cn("h-3 w-3", isSyncingLiked && "animate-spin")} />
                      </Button>
                    </>
                  )}
                </Link>
              ) : (
                <button
                  onClick={handleSyncLikedSongs}
                  disabled={isSyncingLiked}
                  title={isCollapsed ? 'Sync Liked Songs' : undefined}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2 text-sm rounded-md transition-colors w-full",
                    isCollapsed && "justify-center px-0",
                    "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                  )}
                >
                  <Heart className="h-4 w-4" />
                  {!isCollapsed && (
                    <>
                      <span>{isSyncingLiked ? 'Syncing...' : 'Sync Liked Songs'}</span>
                      {isSyncingLiked && <RefreshCw className="h-3 w-3 ml-auto animate-spin" />}
                    </>
                  )}
                </button>
              )}
              <NavItem
                to="/downloads"
                icon={<Download className="h-4 w-4" />}
                label="Downloads"
                active={currentPath.startsWith('/downloads')}
                collapsed={isCollapsed}
              />
              <NavItem
                to="/tasks"
                icon={<ListTodo className="h-4 w-4" />}
                label="Tasks"
                active={currentPath.startsWith('/tasks')}
                collapsed={isCollapsed}
              />
            </nav>
          </div>

          {/* Insights Section */}
          <div>
            {!isCollapsed && (
              <h3 className="px-3 mb-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Insights
              </h3>
            )}
            <nav className="space-y-1">
              <NavItem
                to="/dashboard/analytics"
                icon={<BarChart3 className="h-4 w-4" />}
                label="Analytics"
                active={currentPath.includes('/analytics')}
                collapsed={isCollapsed}
              />
              <NavItem
                to="/dashboard/history"
                icon={<Clock className="h-4 w-4" />}
                label="History"
                active={currentPath.includes('/dashboard/history')}
                collapsed={isCollapsed}
              />
              <NavItem
                to="/music-identity"
                icon={<User className="h-4 w-4" />}
                label="Music Identity"
                active={currentPath.startsWith('/music-identity')}
                collapsed={isCollapsed}
              />
              <NavItem
                to="/dashboard/library-growth"
                icon={<TrendingUp className="h-4 w-4" />}
                label="Library Growth"
                active={currentPath.includes('/library-growth')}
                collapsed={isCollapsed}
              />
            </nav>
          </div>

          {/* Playlists Section */}
          <div>
            <div className={cn(
              "flex items-center mb-2",
              isCollapsed ? "justify-center px-0" : "justify-between px-3"
            )}>
              {!isCollapsed && (
                <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  Playlists
                </h3>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="h-6 w-6 p-0 hover:bg-primary/10"
                asChild
              >
                <Link to="/playlists" title={isCollapsed ? 'Playlists' : undefined}>
                  <Plus className="h-3.5 w-3.5" />
                </Link>
              </Button>
            </div>
            <nav className="space-y-0.5">
              {playlists
                ?.filter((p: { name: string; isLikedSongs?: boolean }) => !isLikedSongsPlaylist(p))
                .slice(0, isCollapsed ? 5 : 8)
                .map((playlist: { id: string; name: string; songCount?: number }) => (
                <Link
                  key={playlist.id}
                  to="/playlists/$id"
                  params={{ id: playlist.id }}
                  title={isCollapsed ? playlist.name : undefined}
                  className={cn(
                    "flex items-center gap-2 px-3 py-2 text-sm rounded-md transition-colors group/playlist",
                    "hover:bg-accent/50 text-muted-foreground hover:text-foreground",
                    isCollapsed && "justify-center px-0",
                    currentPath === `/playlists/${playlist.id}` && "bg-accent text-foreground"
                  )}
                >
                  <div className="w-8 h-8 rounded bg-gradient-to-br from-primary/20 to-purple-500/20 flex items-center justify-center flex-shrink-0">
                    {playlist.name.includes('❤️') ? (
                      <Heart className="h-3.5 w-3.5 text-red-500" />
                    ) : (
                      <ListMusic className="h-3.5 w-3.5 text-primary/70" />
                    )}
                  </div>
                  {!isCollapsed && (
                    <div className="min-w-0 flex-1 scroll-text-container">
                      <span className="scroll-text">{playlist.name}</span>
                    </div>
                  )}
                </Link>
              ))}
              {playlists?.filter((p: { name: string; isLikedSongs?: boolean }) => !isLikedSongsPlaylist(p)).length > (isCollapsed ? 5 : 8) && (
                <Link
                  to="/playlists"
                  title={isCollapsed ? 'See all playlists' : undefined}
                  className={cn(
                    "flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground hover:text-foreground transition-colors",
                    isCollapsed && "justify-center px-0"
                  )}
                >
                  {!isCollapsed && <span>See all playlists</span>}
                  <ChevronRight className="h-3 w-3" />
                </Link>
              )}
            </nav>
          </div>
        </div>
      </ScrollArea>

      {/* Bottom Settings & Sign Out */}
      <div className={cn("p-3 border-t space-y-1", isCollapsed && "flex flex-col items-center")}>
        <div className={cn(
          "flex items-center gap-2",
          isCollapsed && "flex-col"
        )}>
          {isAdmin && (
            <NavItem
              to="/admin"
              icon={<Shield className="h-4 w-4" />}
              label="Admin"
              active={currentPath.startsWith('/admin')}
              collapsed={isCollapsed}
            />
          )}
          <NavItem
            to="/settings"
            icon={<Settings className="h-4 w-4" />}
            label="Settings"
            active={currentPath.startsWith('/settings')}
            collapsed={isCollapsed}
          />
          <ThemeToggle />
        </div>
        <button
          onClick={async () => {
            await signOutAndClear();
          }}
          title={isCollapsed ? 'Sign Out' : undefined}
          className={cn(
            "flex items-center gap-3 px-3 py-2 text-sm rounded-md transition-colors w-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive",
            isCollapsed && "justify-center px-0 w-auto"
          )}
        >
          <LogOut className="h-4 w-4" />
          {!isCollapsed && <span>Sign Out</span>}
        </button>
        {/* Version, commit and GitHub link (#433). The sidebar is desktop-only (hidden below md). */}
        <AppFooterLinks collapsed={isCollapsed} className={cn("pt-2", !isCollapsed && "px-3")} />
      </div>
    </aside>
  );
}

/**
 * Right Sidebar Component
 * Layout based on reference image 1:
 * - Now Playing (large album art) at top
 * - Top Artists (numbered 1-5)
 * - Most Played Songs
 * - Recommendations at bottom
 *
 * Uses deferred data loading to reduce initial page load time.
 * Non-critical sidebar data is fetched after the main content renders.
 */
function RightSidebar() {
  const glass = useGlassUi();
  const playlist = useAudioStore((s) => s.playlist);
  const currentSongIndex = useAudioStore((s) => s.currentSongIndex);
  const currentSong = playlist[currentSongIndex];
  const isPlaying = useAudioStore((s) => s.isPlaying);
  const playNow = useAudioStore((s) => s.playNow);
  const addToQueueEnd = useAudioStore((s) => s.addToQueueEnd);

  // Deferred loading: Wait before fetching non-critical sidebar data
  const shouldFetchSidebarData = useDeferredRender(800);

  // Fetch top artists - deferred to reduce initial load
  const { data: topArtists } = useQuery({
    queryKey: ['top-artists'],
    queryFn: async () => {
      const response = await fetch('/api/library/top-artists?limit=5');
      if (!response.ok) return [];
      const data = await response.json();
      return data.artists || [];
    },
    staleTime: 10 * 60 * 1000, // 10 minutes
    enabled: shouldFetchSidebarData, // Defer until after initial render
  });

  // Fetch unified artist cover images (Aurral + Deezer merged) in a single request
  const { data: artistImages = {} } = useQuery({
    queryKey: ['all-artist-images'],
    queryFn: async () => {
      const res = await fetch('/api/cover-art/all-artist-images');
      if (!res.ok) return {};
      const json = await res.json();
      return (json.data?.images || {}) as Record<string, string>;
    },
    staleTime: 10 * 60 * 1000,
    enabled: shouldFetchSidebarData,
  });

  // Fetch most played songs - deferred
  const { data: mostPlayedSongs } = useQuery({
    queryKey: ['most-played-songs'],
    queryFn: async () => {
      const response = await fetch('/api/library/most-played?limit=5');
      if (!response.ok) return [];
      const data = await response.json();
      return data.songs || [];
    },
    staleTime: 10 * 60 * 1000, // 10 minutes
    enabled: shouldFetchSidebarData, // Defer until after initial render
  });

  // Fetch recommendations - deferred with longer delay (lowest priority)
  const shouldFetchRecommendations = useDeferredRender(1500);
  const { data: recommendations } = useQuery({
    queryKey: ['sidebar-recommendations'],
    queryFn: async () => {
      const response = await fetch('/api/recommendations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'recommend popular songs' }),
      });
      if (!response.ok) return null;
      return response.json();
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
    enabled: shouldFetchRecommendations, // Defer even more - lowest priority
  });

  // Rank colors for top artists
  const rankColors = [
    'text-yellow-500', // 1st - gold
    'text-gray-400',   // 2nd - silver
    'text-amber-600',  // 3rd - bronze
    'text-primary/70', // 4th
    'text-primary/50', // 5th
  ];

  return (
    <aside className={cn("relative z-[1] hidden xl:flex flex-col w-72 flex-shrink-0", glass ? "glass-surface my-3 mr-3 overflow-hidden rounded-[26px]" : "border-l bg-card/30")}>
      <ScrollArea className="flex-1">
        <div className="p-4 space-y-5">
          {/* Now Playing - Large Album Art at Top */}
          {currentSong && (
            <div className="space-y-2">
              {/* Large Album Art */}
              <SidebarAlbumArt
                albumId={currentSong.albumId}
                songId={currentSong.id}
                artist={currentSong.artist}
                isPlaying={isPlaying}
              />
              {/* Song Info Below Art */}
              <div className="text-center px-2">
                <h4 className="font-semibold truncate">{currentSong.name || currentSong.title}</h4>
                <p className="text-sm text-muted-foreground truncate">{currentSong.artist || 'Unknown Artist'}</p>
              </div>
            </div>
          )}

          {/* Top Artists - Numbered List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Top Artists
              </h3>
              <Link to="/library/artists" className="text-xs text-primary hover:underline">
                See all
              </Link>
            </div>
            <div className="space-y-1">
              {topArtists?.length > 0 ? (
                topArtists.slice(0, 5).map((artist: { id: string; name: string; albumCount?: number; songCount?: number; totalPlays?: number }, index: number) => (
                  <Link
                    key={artist.id}
                    to="/library/artists/$id"
                    params={{ id: artist.id }}
                    className="flex items-center gap-3 p-2 rounded-lg hover:bg-accent/50 transition-colors group"
                  >
                    <span className={cn("font-bold text-lg w-5", rankColors[index])}>
                      {index + 1}
                    </span>
                    <SidebarArtistAvatar
                      name={artist.name}
                      metadataImageUrl={artistImages[artist.name.toLowerCase()]}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate group-hover:text-primary transition-colors">
                        {artist.name}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {artist.totalPlays ? `${artist.totalPlays} plays` : `${artist.songCount || 0} songs`}
                      </p>
                    </div>
                    <ChevronRight className="h-4 w-4 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
                  </Link>
                ))
              ) : (
                // Loading placeholder
                [...Array(3)].map((_, i) => (
                  <div key={i} className="flex items-center gap-3 p-2 animate-pulse">
                    <div className="w-5 h-5 bg-muted rounded" />
                    <div className="w-10 h-10 rounded-full bg-muted" />
                    <div className="flex-1 space-y-1">
                      <div className="h-3 bg-muted rounded w-3/4" />
                      <div className="h-2 bg-muted rounded w-1/2" />
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Most Played Songs */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Most Played
              </h3>
            </div>
            <div className="space-y-1">
              {mostPlayedSongs?.length > 0 ? (
                mostPlayedSongs.slice(0, 5).map((song: { id: string; name: string; artist: string; album?: string; albumId?: string; url: string }, index: number) => (
                  <div
                    key={song.id}
                    onClick={() => playNow(song.id, {
                      id: song.id,
                      name: song.name,
                      artist: song.artist,
                      url: song.url,
                      albumId: song.albumId || '',
                      duration: 0,
                      track: 0,
                    })}
                    className="flex items-center gap-3 p-2 rounded-lg hover:bg-accent/50 transition-colors cursor-pointer group"
                  >
                    <span className={cn("font-bold text-lg w-5", rankColors[index])}>
                      {index + 1}
                    </span>
                    <SidebarSongArt albumId={song.albumId} songId={song.id} artist={song.artist} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate group-hover:text-primary transition-colors">
                        {song.name}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">{song.artist}</p>
                    </div>
                    <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0 hover:bg-primary/20 hover:text-primary" onClick={(e) => { e.stopPropagation(); playNow(song.id, { id: song.id, name: song.name, artist: song.artist, url: song.url, albumId: song.albumId || '', duration: 0, track: 0 }); }} title="Play now">
                        <Play className="h-3.5 w-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0 hover:bg-primary/20 hover:text-primary" onClick={(e) => { e.stopPropagation(); addToQueueEnd([{ id: song.id, name: song.name, artist: song.artist, url: song.url, albumId: song.albumId || '', duration: 0, track: 0 }]); toast.success(`Added "${song.name}" to queue`); }} title="Add to queue">
                        <ListPlus className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))
              ) : (
                // Loading placeholder
                [...Array(3)].map((_, i) => (
                  <div key={i} className="flex items-center gap-3 p-2 animate-pulse">
                    <div className="w-5 h-5 bg-muted rounded" />
                    <div className="w-10 h-10 rounded-full bg-muted" />
                    <div className="flex-1 space-y-1">
                      <div className="h-3 bg-muted rounded w-3/4" />
                      <div className="h-2 bg-muted rounded w-1/2" />
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Recently Played Songs */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Recently Played
              </h3>
            </div>
            <div className="space-y-1">
              {playlist.length > 0 ? (
                // Show from current playlist/queue
                playlist.slice(0, 5).map((song, index) => (
                  <div
                    key={`${song.id}-${index}`}
                    className={cn(
                      "flex items-center gap-3 p-2 rounded-lg transition-colors cursor-pointer group",
                      "hover:bg-accent/50",
                      index === currentSongIndex && "bg-accent"
                    )}
                    onClick={() => playNow(song.id, song)}
                  >
                    <SidebarSongArt albumId={song.albumId} songId={song.id} artist={song.artist} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate">{song.name || song.title}</p>
                      <p className="text-xs text-muted-foreground truncate">{song.artist}</p>
                    </div>
                    {index === currentSongIndex && isPlaying ? (
                      <span className="audio-wave !h-3.5">
                        <span className="audio-wave-bar !w-[2.5px] !bg-primary" />
                        <span className="audio-wave-bar !w-[2.5px] !bg-primary" />
                        <span className="audio-wave-bar !w-[2.5px] !bg-primary" />
                        <span className="audio-wave-bar !w-[2.5px] !bg-primary" />
                      </span>
                    ) : (
                      <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        <Button variant="ghost" size="sm" className="h-7 w-7 p-0 hover:bg-primary/20 hover:text-primary" onClick={(e) => { e.stopPropagation(); playNow(song.id, song); }} title="Play now">
                          <Play className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" className="h-7 w-7 p-0 hover:bg-primary/20 hover:text-primary" onClick={(e) => { e.stopPropagation(); addToQueueEnd([song]); toast.success(`Added "${song.name || song.title}" to queue`); }} title="Add to queue">
                          <ListPlus className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                ))
              ) : (
                <p className="text-xs text-muted-foreground px-2">No songs played yet</p>
              )}
            </div>
          </div>

          {/* Recommendations */}
          <RecommendationsSection recommendations={recommendations} />
        </div>
      </ScrollArea>
    </aside>
  );
}

/**
 * Recommendations Section with Queue buttons
 */
interface Recommendation {
  song: string;
  foundInLibrary?: boolean;
  songId?: string;
  url?: string;
  actualSong?: {
    id: string;
    url: string;
    name: string;
    artist: string;
    album?: string;
    albumId?: string;
    duration?: number;
    track?: number;
  };
}

const RecommendationsSection = memo(function RecommendationsSection({ recommendations }: { recommendations: Recommendation[] }) {
  const addToQueueEnd = useAudioStore((s) => s.addToQueueEnd);
  const addPlaylist = useAudioStore((s) => s.addPlaylist);

  const handleAddToQueue = useCallback((rec: Recommendation) => {
    if (rec.actualSong || (rec.songId && rec.url)) {
      const song = rec.actualSong || {
        id: rec.songId!,
        url: rec.url!,
        name: rec.song.split(' - ')[1] || rec.song,
        artist: rec.song.split(' - ')[0] || 'Unknown',
        albumId: '',
        duration: 0,
        track: 0,
      };
      addToQueueEnd([song]);
      toast.success(`Added to queue: ${song.name}`);
    } else {
      toast.error('Song not available in library');
    }
  }, [addToQueueEnd]);

  const handlePlayNow = useCallback((rec: Recommendation) => {
    if (rec.actualSong || (rec.songId && rec.url)) {
      const song = rec.actualSong || {
        id: rec.songId!,
        url: rec.url!,
        name: rec.song.split(' - ')[1] || rec.song,
        artist: rec.song.split(' - ')[0] || 'Unknown',
        albumId: '',
        duration: 0,
        track: 0,
      };
      // Use addPlaylist which sets playlist, currentSongIndex, and isPlaying atomically
      addPlaylist([song]);
    } else {
      toast.error('Song not available in library');
    }
  }, [addPlaylist]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          Recommended
        </h3>
        <Link to="/dashboard" className="text-xs text-primary hover:underline">
          See all
        </Link>
      </div>
      <div className="space-y-1">
        {recommendations?.data?.recommendations?.slice(0, 4).map((rec: Recommendation, index: number) => (
          <div
            key={index}
            className={cn(
              "flex items-center gap-2 p-2 rounded-lg transition-colors group cursor-pointer",
              "hover:bg-accent/50",
              rec.foundInLibrary && "border-l-2 border-green-500"
            )}
            onClick={() => handlePlayNow(rec)}
          >
            <SidebarSongArt
              albumId={rec.actualSong?.albumId}
              songId={rec.songId}
              artist={rec.song.split(' - ')[0]}
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium truncate">{rec.song.split(' - ')[1] || rec.song}</p>
              <p className="text-xs text-muted-foreground truncate">{rec.song.split(' - ')[0]}</p>
            </div>
            {/* Action buttons - show on hover */}
            {(rec.foundInLibrary || rec.songId || rec.actualSong) && (
              <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0 hover:bg-primary/20 hover:text-primary" onClick={(e) => { e.stopPropagation(); handlePlayNow(rec); }} title="Play now">
                  <Play className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0 hover:bg-primary/20 hover:text-primary" onClick={(e) => { e.stopPropagation(); handleAddToQueue(rec); }} title="Add to queue">
                  <ListPlus className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}
          </div>
        )) || (
          [...Array(3)].map((_, i) => (
            <div key={i} className="flex items-center gap-3 p-2 animate-pulse">
              <div className="w-10 h-10 rounded-md bg-muted" />
              <div className="flex-1 space-y-1">
                <div className="h-3 bg-muted rounded w-3/4" />
                <div className="h-2 bg-muted rounded w-1/2" />
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
});

/**
 * Navigation Item Component - memoized to prevent unnecessary re-renders
 */
interface NavItemProps {
  to: string;
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  collapsed?: boolean;
}

const NavItem = memo(function NavItem({ to, icon, label, active, collapsed }: NavItemProps) {
  return (
    <Link
      to={to}
      title={collapsed ? label : undefined}
      className={cn(
        "flex items-center gap-3 px-3 py-2 text-sm rounded-md transition-colors",
        collapsed && "justify-center px-0",
        active
          ? "bg-primary/10 text-primary font-medium"
          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      )}
    >
      {icon}
      {!collapsed && <span>{label}</span>}
    </Link>
  );
});
