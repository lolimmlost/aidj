import { shouldRestartOnPrevious, RESTART_CURRENT_EVENT } from '@/lib/player/previous';
import { useRef, useEffect, useCallback, useState, useMemo } from 'react';
import {
  SkipBack,
  SkipForward,
  Play,
  Pause,
  Loader2,
  Volume2,
  VolumeX,
  Shuffle,
  Repeat,
  Maximize2,
  MicVocal,
  AudioWaveform,
  Smartphone,
  Speaker,
  Repeat1,
  ChevronDown,
  ListMusic,
} from 'lucide-react';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { AlbumArt, getCoverArtUrl } from '@/components/ui/album-art';
import { DevicePicker } from '@/components/layout/DevicePicker';
import { useAudioStore } from '@/lib/stores/audio';
import { useSleepTimer } from '@/lib/stores/sleep-timer';
import { AIDJToggle } from '@/components/ai-dj-toggle';
import { scrobbleSong } from '@/lib/services/navidrome';
import { useSongFeedback } from '@/lib/hooks/useSongFeedback';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { queryKeys } from '@/lib/query';
import { usePlaybackSync, sendRemoteCommand, placePicked } from '@/lib/hooks/usePlaybackSync';
import { useSpeakerSync, controlSpeaker } from '@/lib/hooks/useSpeakerSync';
import { refreshRecentlyPlayedIds } from '@/lib/utils/recently-played';
import { useSpeakerOutput } from '@/lib/stores/speaker-output';
import { ResumePlaybackPrompt } from './ResumePlaybackPrompt';
import { NowPlayingFullscreen } from './NowPlayingFullscreen';
import { labLog } from '@/lib/dj-lab/log';

// Import extracted hooks
import { useDualDeckAudio, hasRealSong, Song, SILENT_AUDIO_DATA_URL, type SetActiveDeckOptions } from '@/lib/hooks/useDualDeckAudio';
import { withActiveDeckGain } from '@/lib/hooks/deckGainBackstop';
import { useCrossfade } from '@/lib/hooks/useCrossfade';
import { useStallRecovery } from '@/lib/hooks/useStallRecovery';
import { useMediaSession } from '@/lib/hooks/useMediaSession';
import { usePlayerKeyboardShortcuts } from '@/lib/hooks/usePlayerKeyboardShortcuts';
import { withShortcut } from '@/lib/keyboard-shortcuts';
import { usePlaybackStateSync } from '@/lib/hooks/usePlaybackStateSync';
import { useWebAudioGraph } from '@/lib/hooks/useWebAudioGraph';
import { useDeckEventHandlers } from '@/lib/hooks/useDeckEventHandlers';
import { useSongLoader } from '@/lib/hooks/useSongLoader';
import { useAIDJRefill } from '@/lib/hooks/useAIDJRefill';
import { useNativeAudioEngine, isNativeAudioMode, nativeRecordsSkip } from '@/lib/hooks/useNativeAudioEngine';
import { getNativeAnalyser } from '@/components/visualizer/native-analyser';
import { NativeAudio } from '@/lib/mobile/native-audio';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';
import { haptic } from '@/lib/utils/haptics';
import { dismissAutoplayPrompt, registerAudioUnlocker } from '@/lib/utils/audio-unlock';
import { registerHandoffSeekApplier } from '@/lib/services/playback-handoff';
import { canViewTransition, suppressTransitionNames, waitForImage, withViewTransition, withViewTransitionAsync } from '@/lib/utils/view-transition';
import { LikeHeart, type LikeEffect } from '@/components/player/LikeHeart';
import { useGlassUi } from '@/lib/hooks/useGlassUi';
import { useIsPhone } from '@/lib/hooks/useIsPhone';
import { Waveform } from '@/components/glass/Waveform';
import { MiniVinyl } from '@/components/glass/MiniVinyl';
import { isStillDownloading } from '@/lib/utils/deck-download';

/**
 * Spend a user gesture on an idle deck so a later play() isn't refused by
 * autoplay policy. A deck with no source gets a silent clip; a deck holding a
 * song is played and paused in the same tick, so nothing is heard.
 */
function primeDeckForGesture(deck: HTMLAudioElement | null) {
  if (!deck || !deck.paused) return;
  if (!deck.getAttribute('src')) {
    deck.src = SILENT_AUDIO_DATA_URL;
    deck.play()
      .then(() => {
        deck.pause();
        // Only strip the silent clip if nothing loaded a song meanwhile.
        if (deck.getAttribute('src') === SILENT_AUDIO_DATA_URL) {
          deck.removeAttribute('src');
          deck.load();
        }
      })
      .catch(() => { /* best-effort */ });
    return;
  }
  deck.play().catch(() => { /* AbortError from the pause below is expected */ });
  deck.pause();
}

// Helper function for time formatting
const formatTime = (time: number) => {
  if (!isFinite(time) || time < 0) return '0:00';
  const minutes = Math.floor(time / 60);
  const seconds = Math.floor(time % 60);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
};

/**
 * Compact Player Bar for the new three-column layout
 * Fixed at the bottom of the screen
 *
 * Refactored to use extracted hooks for better maintainability:
 * - useDualDeckAudio: Dual-deck audio element management
 * - useCrossfade: Equal power crossfade between decks
 * - useStallRecovery: Stall detection and recovery
 * - useMediaSession: iOS lock screen controls
 * - usePlayerKeyboardShortcuts: Keyboard shortcuts
 * - usePlaybackStateSync: Store/audio state synchronization
 */
/** `onCollapse`: the ⌄ button hides the bar (the layout keeps it mounted, so playback goes on) */
export function PlayerBar({ onCollapse }: { onCollapse?: () => void } = {}) {
  // Glass design: frosted card + waveform progress on mobile.
  const glass = useGlassUi();
  const phone = useIsPhone();
  // iOS app (Capacitor): AVPlayer owns playback; the <audio> decks, Web Audio
  // graph and the web lock-screen/stall/visibility hooks stay off (#165, #166).
  const nativeAudio = useMemo(() => isNativeAudioMode(), []);
  const upcomingCount = useAudioStore((s) => s.getUpcomingQueue().length);
  const toggleQueuePanel = useAudioStore((s) => s.toggleQueuePanel);
  // Cross-device playback sync (WebSocket + REST)
  usePlaybackSync();
  // House speaker output via Music Assistant (#244)
  useSpeakerSync();
  // Shuffle reads recent plays synchronously — have them ready before the first tap.
  useEffect(() => { void refreshRecentlyPlayedIds(); }, []);

  // Dual-deck audio system
  const {
    deckARef,
    deckBRef,
    activeDeckRef,
    getActiveDeck,
    getInactiveDeck,
    setActiveDeck,
  } = useDualDeckAudio();

  // Web Audio API graph for crossfade via GainNodes
  const {
    analyserRef: webAudioAnalyserRef,
    isInitialized: webAudioInitialized,
    initializeGraph,
    scheduleGainRamp,
    cancelGainRamp,
    setGainImmediate,
    getGainValue,
    setMasterVolume,
    resumeContext,
    kickOutput,
  } = useWebAudioGraph();

  // Track consecutive stream failures to prevent infinite skip loops
  const consecutiveFailuresRef = useRef(0);

  // Stable helper: ensures Web Audio graph is initialized before play().
  // Uses a ref so it can be called from effects without adding deps that cause re-runs.
  const ensureGraphInitializedRef = useRef<() => void>(() => {});
  // Outside a tap, initializeGraph declines when the context would start
  // suspended (#583): the deck keeps playing on the plain element and the next
  // tap below creates the graph.
  // eslint-disable-next-line react-hooks/refs -- latest-ref pattern: keep the closure fresh each render
  ensureGraphInitializedRef.current = () => {
    if (!webAudioInitialized && deckARef.current && deckBRef.current) {
      if (initializeGraph(deckARef.current, deckBRef.current)) {
        setMasterVolume(volume);
        // The graph starts with A audible; the deck playing now may be B.
        const active = activeDeckRef.current;
        setGainImmediate(active, 1);
        setGainImmediate(active === 'A' ? 'B' : 'A', 0);
      }
    }
    resumeContext();
  };

  // #583: a remote skip or autoplay can't create the graph (no gesture), and a
  // context can sit suspended after its resume timed out. The next tap
  // anywhere on the page while a deck plays fixes both, inside that tap.
  useEffect(() => {
    if (nativeAudio) return;
    const onTap = () => {
      const deck = activeDeckRef.current === 'A' ? deckARef.current : deckBRef.current;
      if (!deck || deck.paused || !hasRealSong(deck)) return;
      ensureGraphInitializedRef.current();
    };
    document.addEventListener('pointerdown', onTap, true);
    document.addEventListener('touchend', onTap, true);
    return () => {
      document.removeEventListener('pointerdown', onTap, true);
      document.removeEventListener('touchend', onTap, true);
    };
  }, [nativeAudio, activeDeckRef, deckARef, deckBRef]);

  // Async starts (radio) call unlockAudioForGesture() inside the tap; this is
  // what it runs. Creating/resuming the AudioContext and calling play() on
  // each idle deck within the gesture is what iOS needs before a later,
  // non-gesture play() is allowed (#311).
  useEffect(() => {
    // Native playback needs no gesture unlock, and priming the <audio> decks
    // would fight AVPlayer for the audio session / lock screen.
    if (nativeAudio) return;
    return registerAudioUnlocker(() => {
      ensureGraphInitializedRef.current();
      kickOutput(); // inside the tap: revive a dead output after the page was away (#451)
      primeDeckForGesture(deckARef.current);
      primeDeckForGesture(deckBRef.current);
    });
  }, [nativeAudio, deckARef, deckBRef, kickOutput]);
  // The "needs a tap" toast is moot once anything starts playback.
  useEffect(() => useAudioStore.subscribe((s, prev) => {
    if (s.isPlaying && !prev.isPlaying) dismissAutoplayPrompt();
  }), []);

  // Scrobble tracking refs
  const hasScrobbledRef = useRef<boolean>(false);
  const scrobbleThresholdReachedRef = useRef<boolean>(false);
  const currentSongIdRef = useRef<string | null>(null);

  // Snapshot of playback position — updated continuously via timeupdate,
  // read by handleNextSong so it gets the real position even when the deck
  // has already been reassigned to the next song on a rapid skip.
  const playbackSnapshotRef = useRef<{ currentTime: number; duration: number; songId: string | null }>({ currentTime: 0, duration: 0, songId: null });

  // UI state
  const [isLoading, setIsLoading] = useState(false);
  const [showFullscreen, setShowFullscreen] = useState(false);
  const [fullscreenInitialMode, setFullscreenInitialMode] = useState<'art' | 'lyrics' | 'visualizer'>('art');
  // Opened via a view transition: the mini-player art morphs into the big art
  // (#289), so the fullscreen view skips its own slide animation.
  const [fullscreenViaTransition, setFullscreenViaTransition] = useState(false);

  // The fullscreen art (600px) for the current song, preloaded below. The open
  // morph waits briefly for it to decode so the transition's "after" snapshot
  // contains the image instead of an empty frame that pops in later (#289).
  const bigArtRef = useRef<HTMLImageElement | null>(null);

  const openFullscreen = useCallback((mode: 'art' | 'lyrics' | 'visualizer' = 'art') => {
    // Only art mode has a big artwork to morph into; other modes slide up.
    const morph = mode === 'art' && canViewTransition();
    const t0 = performance.now();
    const open = () => {
      setFullscreenViaTransition(morph);
      setFullscreenInitialMode(mode);
      setShowFullscreen(true);
      // Tap → first frame of the open sheet, for the page log (the mini bar → full screen lag).
      requestAnimationFrame(() => requestAnimationFrame(() => {
        labLog('np open', { mode, morph, paint: Math.round(performance.now() - t0) });
      }));
    };
    if (!morph) {
      open();
      return;
    }
    const img = bigArtRef.current;
    const ready = img?.decode
      ? Promise.race([img.decode().catch(() => undefined), new Promise((r) => setTimeout(r, 200))])
      : Promise.resolve();
    void ready.then(() => {
      // An album page's cover is always named album-art; left named it would
      // float above the sliding sheet instead of receding with the page.
      const restoreNames = suppressTransitionNames('[data-album-hero-art]');
      withViewTransition(open, ['np-open'], restoreNames);
    });
  }, []);

  // The sheet only carries the np-sheet name when it opened with the morph.
  // Name it for a transition that closes it anyway, so it slides down instead
  // of cross-fading with the page.
  const nameSheetForClose = () => {
    const sheet = document.querySelector<HTMLElement>('[data-np-sheet]');
    if (sheet) sheet.style.viewTransitionName = 'np-sheet';
  };

  const navigate = useNavigate();

  // Fullscreen → album page as ONE transition: the big art morphs into the
  // album page's cover (both named album-art) while the sheet leaves, instead
  // of the art flying back to the mini player and the page cutting over (#289).
  const openAlbumFromFullscreen = useCallback((artistId: string, albumId: string) => {
    const close = () => {
      // Unmount the sheet in this same commit (no 300ms slide-out), or its big
      // art would still be named album-art when the album page is captured.
      setFullscreenViaTransition(true);
      setShowFullscreen(false);
      setFullscreenInitialMode('art');
    };
    const go = () => navigate({
      to: '/library/artists/$id/albums/$albumId',
      params: { id: artistId, albumId },
      viewTransition: false, // we're already inside our own transition
    });
    if (!canViewTransition()) {
      close();
      void go();
      return;
    }
    // Two elements named album-art in one snapshot cancel the transition: if
    // the page under the sheet is itself an album page, hide its cover's name
    // for the "before" capture and restore it right after.
    const restoreNames = suppressTransitionNames('[data-album-hero-art]');
    const bigArt = document.querySelector<HTMLElement>('[data-np-art]');
    if (bigArt) bigArt.style.viewTransitionName = 'album-art';
    nameSheetForClose();
    withViewTransitionAsync(
      () => {
        restoreNames();
        close();
      },
      async () => {
        await go();
        await waitForImage('[data-album-hero-art]');
      },
      ['np-to-album'],
    );
  }, [navigate]);

  // Fullscreen → artist page as one transition. Closing and navigating
  // separately would start two transitions, and the router's would abort the
  // sheet's slide-down midway.
  const openArtistFromFullscreen = useCallback((artistId: string) => {
    const close = () => {
      setFullscreenViaTransition(true);
      setShowFullscreen(false);
      setFullscreenInitialMode('art');
    };
    const go = () => navigate({
      to: '/library/artists/$id',
      params: { id: artistId },
      viewTransition: false, // we're already inside our own transition
    });
    if (!canViewTransition()) {
      close();
      void go();
      return;
    }
    const restoreNames = suppressTransitionNames('[data-album-hero-art]');
    nameSheetForClose();
    withViewTransitionAsync(
      () => {
        restoreNames();
        close();
      },
      async () => { await go(); },
      ['np-close'],
    );
  }, [navigate]);

  const closeFullscreen = useCallback(() => {
    const close = () => {
      setShowFullscreen(false);
      setFullscreenInitialMode('art');
    };
    if (fullscreenViaTransition && canViewTransition()) {
      const restoreNames = suppressTransitionNames('[data-album-hero-art]');
      withViewTransition(close, ['np-close'], restoreNames);
    } else close();
  }, [fullscreenViaTransition]);

  // Track canplay/error handlers for cleanup
  const canPlayHandlerRef = useRef<(() => void) | null>(null);
  const errorHandlerRef = useRef<((e: Event) => void) | null>(null);

  // Store hooks
  const {
    playlist,
    currentSongIndex,
    isPlaying,
    currentTime,
    duration,
    volume,
    isShuffled,
    setIsPlaying,
    setCurrentTime,
    setDuration,
    setVolume,
    nextSong,
    previousSong,
    toggleShuffle,
    repeatMode,
    toggleRepeat,
    setAIUserActionInProgress,
    markUserPause,
  } = useAudioStore();

  // Transfer to this device (#584): seek the active deck to the handed-off
  // position before it plays, when it already holds that song. Otherwise the
  // song loader's canplay picks the position up.
  useEffect(() => registerHandoffSeekApplier((req) => {
    if (nativeAudio) {
      // Native: seek AVPlayer when it already holds the handed-off song.
      if (currentSongIdRef.current !== req.songId) return false;
      const current = useAudioStore.getState().currentTime;
      const seekTo = Math.max(0, 'shiftSec' in req ? current - req.shiftSec : req.positionSec);
      void NativeAudio.seek({ positionSec: seekTo });
      setCurrentTime(seekTo);
      return true;
    }
    const deck = activeDeckRef.current === 'A' ? deckARef.current : deckBRef.current;
    if (!deck || currentSongIdRef.current !== req.songId || deck.readyState < 1 || !hasRealSong(deck)) return false;
    const target = 'shiftSec' in req ? deck.currentTime - req.shiftSec : req.positionSec;
    const max = isFinite(deck.duration) && deck.duration > 1 ? deck.duration - 0.5 : Infinity;
    const seekTo = Math.min(Math.max(0, target), max);
    try {
      deck.currentTime = seekTo;
    } catch {
      return false;
    }
    setCurrentTime(seekTo);
    console.log(`[HANDOFF] Seeked deck ${activeDeckRef.current} to ${seekTo.toFixed(1)}s`);
    return true;
  }), [nativeAudio, activeDeckRef, deckARef, deckBRef, setCurrentTime]);

  const currentSong = useMemo(() => playlist[currentSongIndex] || null, [playlist, currentSongIndex]) as Song | null;

  // Keep the fullscreen art warm for the open morph (see bigArtRef). Same URL
  // as ArtMode's <img>, so the browser cache serves it when the sheet renders.
  // The previous/next songs are warmed too, so swipe-to-skip lands on an image
  // that's already loaded instead of one that pops in after the slide.
  const bigArtFor = (s: Song | null | undefined) => (s ? getCoverArtUrl(s.albumId || s.id, 600) : null);
  const bigArtUrl = bigArtFor(currentSong);
  const prevArtUrl = bigArtFor(playlist[currentSongIndex - 1] as Song | undefined);
  const nextArtUrl = bigArtFor(playlist[currentSongIndex + 1] as Song | undefined);
  const neighbourArtRef = useRef<HTMLImageElement[]>([]);
  useEffect(() => {
    if (!bigArtUrl) {
      bigArtRef.current = null;
      return;
    }
    const img = new Image();
    img.src = bigArtUrl;
    bigArtRef.current = img;
  }, [bigArtUrl]);
  useEffect(() => {
    neighbourArtRef.current = [prevArtUrl, nextArtUrl].filter((u): u is string => !!u).map((u) => {
      const img = new Image();
      img.src = u;
      return img;
    });
  }, [prevArtUrl, nextArtUrl]);
  const queryClient = useQueryClient();

  // Remote device state for cross-device sync indicator
  const remoteDevice = useAudioStore((s) => s.remoteDevice);
  const sleepExpiresAt = useSleepTimer((s) => s.expiresAt);
  const clearSleepTimer = useSleepTimer((s) => s.clear);

  // A house speaker (#244) takes over the remote display: same green
  // "playing elsewhere" treatment, but position/state come from the speaker.
  const activeSpeaker = useSpeakerOutput((s) => s.active);
  const speakerStatus = useSpeakerOutput((s) => s.status);
  const speakerConnecting = useSpeakerOutput((s) => s.connecting);
  const speakerMode = !!activeSpeaker;
  const remoteView = speakerMode
    ? {
        isPlaying: speakerStatus?.state === 'playing',
        currentPositionMs: speakerStatus ? Math.round(speakerStatus.positionSec * 1000) : null,
        updatedAt: speakerStatus?.receivedAt ?? null,
        durationMs: speakerStatus?.durationSec ? speakerStatus.durationSec * 1000 : null,
        deviceName: activeSpeaker.name,
      }
    : remoteDevice;
  const isRemotePlaying = !!remoteView?.isPlaying;
  const [remoteEstimatedPositionMs, setRemoteEstimatedPositionMs] = useState(0);

  // Interpolate remote playback position every second
  useEffect(() => {
    const positionMs = remoteView?.currentPositionMs;
    const updatedAt = remoteView?.updatedAt;
    const durationMs = remoteView?.durationMs;
    if (!isRemotePlaying || !updatedAt || positionMs == null) {
      setRemoteEstimatedPositionMs(positionMs ?? 0);
      return;
    }
    setRemoteEstimatedPositionMs(positionMs);
    const interval = setInterval(() => {
      const pos = positionMs + (Date.now() - updatedAt);
      setRemoteEstimatedPositionMs(durationMs ? Math.min(pos, durationMs) : pos);
    }, 1000);
    return () => clearInterval(interval);
  }, [isRemotePlaying, remoteView?.currentPositionMs, remoteView?.updatedAt, remoteView?.durationMs]);

  // Derived values for display: use remote time when remote is playing and local isn't
  const showDevicePicker = useAudioStore((s) => s.isDevicePickerOpen);
  const setDevicePickerOpen = useAudioStore((s) => s.setDevicePickerOpen);
  const devicePickerTriggerRef = useRef<HTMLButtonElement>(null);
  const showRemoteTime = speakerMode || (isRemotePlaying && !isPlaying);
  const displayCurrentTime = showRemoteTime ? remoteEstimatedPositionMs / 1000 : currentTime;
  const displayDuration = showRemoteTime && remoteView?.durationMs ? remoteView.durationMs / 1000 : duration;
  const remoteDeviceLabel = speakerMode
    ? speakerConnecting ? `Connecting to ${activeSpeaker.name}…` : activeSpeaker.name
    : remoteDevice?.deviceName || 'Another device';
  const RemoteDeviceIcon = speakerMode ? Speaker : Smartphone;

  // The picker also lists this account's other devices, so it must stay
  // reachable when Music Assistant isn't configured or is down — otherwise a
  // locally playing device has no way to hand playback to a phone.
  const showSpeakerButton = !showRemoteTime;
  const speakerButton = showSpeakerButton && (
    <Button
      variant="ghost"
      size="sm"
      className="h-8 w-8 p-0 flex-shrink-0"
      onClick={(e) => {
        e.stopPropagation();
        // Rendered in both the mobile and desktop bars (one hidden) — anchor
        // the picker to the copy that was actually tapped.
        devicePickerTriggerRef.current = e.currentTarget;
        setDevicePickerOpen(!showDevicePicker);
      }}
      title="Play on another device"
      aria-label="Play on another device"
    >
      <Speaker className="h-4 w-4" />
    </Button>
  );

  const collapseButton = onCollapse && (
    <Button
      variant="ghost"
      size="sm"
      className="h-6 w-6 md:h-8 md:w-8 p-0 flex-shrink-0 text-muted-foreground"
      onClick={onCollapse}
      title="Hide the player"
      aria-label="Hide the player"
    >
      <ChevronDown className="h-4 w-4" />
    </Button>
  );

  // Record a song play in listening history.
  // Called on: natural end, crossfade complete, manual skip/next.
  const recordListeningHistory = useCallback((
    song: Song | null,
    songId: string | null,
    playDuration?: number,
    songDuration?: number,
    userInitiatedSkip?: boolean,
  ) => {
    if (!songId || !song) return;
    // Tag where this play originated so we can tell AI-DJ recommendations
    // apart from manual clicks / radio sessions / autoplay in the logs.
    // Precedence: ai_dj > autoplay > radio > manual. AI DJ insertions can
    // happen during a radio session; the more specific tag wins.
    //
    // aiQueuedSongIds is a Set kept in memory only — it gets wiped on
    // rehydrate (page reload, PWA resume). aiDJRecentlyRecommended is
    // persisted with an 8h window, so we check it first to survive
    // reloads of long sessions.
    const audioState = useAudioStore.getState();
    const isAiDj =
      audioState.aiQueuedSongIds.has(songId) ||
      audioState.aiDJRecentlyRecommended.some((rec) => rec.songId === songId);
    const source: 'ai_dj' | 'autoplay' | 'radio' | 'manual' =
      isAiDj ? 'ai_dj'
      : audioState.autoplayQueuedSongIds.has(songId) ? 'autoplay'
      : audioState.isRadioSession ? 'radio'
      : 'manual';
    fetch('/api/listening-history/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        songId,
        artist: song.artist || 'Unknown',
        title: song.name || song.title || 'Unknown',
        album: song.album,
        genre: song.genre,
        duration: songDuration,
        playDuration,
        userInitiatedSkip,
        source,
      }),
    }).then(() => {
      queryClient.invalidateQueries({ queryKey: ['listening-history'] });
      // Auto-refresh the AI DJ affinity profile after a meaningful chunk of
      // plays. Without this the profile is frozen at onboarding and the
      // "profile-based recommendations (zero API calls)" path keeps picking
      // the same handful of songs forever.
      useAudioStore.getState().recordPlayForProfileTrigger();
    }).catch(err => console.warn('Failed to record listening history:', err));
  }, [queryClient]);

  // Wrap nextSong to record the outgoing song (for manual skip/next button)
  const handleNextSong = useCallback(() => {
    const outgoingSong = currentSong;
    const outgoingSongId = currentSongIdRef.current;
    const activeDeck = getActiveDeck();
    // Use the snapshot for playback position — activeDeck may already be
    // reassigned to the new song on rapid skips, giving stale 0 values.
    const snapshot = playbackSnapshotRef.current;
    const outgoingPlayDuration = snapshot.songId === outgoingSongId ? snapshot.currentTime : activeDeck?.currentTime;
    const outgoingSongDuration = snapshot.songId === outgoingSongId ? snapshot.duration : activeDeck?.duration;
    if (outgoingSong && outgoingSongId && !hasScrobbledRef.current) {
      const thresholdReached = scrobbleThresholdReachedRef.current;
      const recordHere = () => {
        if (thresholdReached) {
          scrobbleSong(outgoingSongId, true)
            .then(() => {
              queryClient.invalidateQueries({ queryKey: ['most-played-songs'] });
              queryClient.invalidateQueries({ queryKey: ['top-artists'] });
            })
            .catch(console.error);
        }
        recordListeningHistory(
          outgoingSong,
          outgoingSongId,
          outgoingPlayDuration,
          outgoingSongDuration,
          true, // userInitiatedSkip — user pressed Next
        );
      };
      // The iPhone app records its plays itself, also without signal. It only can't tell that this
      // was Next: say so before the next song starts.
      if (nativeAudio) void nativeRecordsSkip(outgoingSongId).then((yes) => { if (!yes) recordHere(); });
      else recordHere();
    }
    hasScrobbledRef.current = false;
    scrobbleThresholdReachedRef.current = false;
    nextSong(true); // userSkip — bypass repeat-one lock
  }, [nativeAudio, currentSong, getActiveDeck, nextSong, recordListeningHistory, queryClient]);

  // Shared crossfade state ref - created here so it can be passed to both hooks
  const crossfadeInProgressRef = useRef<boolean>(false);
  // Cooldown after crossfade abort — prevents immediate re-trigger from timeupdate
  const crossfadeAbortedAtRef = useRef<number>(0);
  // setActiveDeck for everything except the crossfade itself: a deck promoted
  // outside a crossfade is forced audible, so a gain-0 deck left by a cancelled
  // crossfade can't become the active deck and mute every later song (#296).
  const setActiveDeckAudible = useCallback(
    (deck: 'A' | 'B', reason: string, opts?: SetActiveDeckOptions) =>
      withActiveDeckGain(setActiveDeck, setGainImmediate, crossfadeInProgressRef)(deck, reason, opts),
    [setActiveDeck, setGainImmediate],
  );

  // Crossfade hook (initialized first since stall recovery needs crossfadeInProgressRef)
  const {
    crossfadeJustCompletedRef,
    startCrossfade,
    cancelCrossfade,
    clearCrossfade,
    resetCrossfadeState,
  } = useCrossfade({
    getActiveDeck,
    getInactiveDeck,
    activeDeckRef,
    crossfadeInProgressRef, // Pass the shared ref
    crossfadeAbortedAtRef,
    scheduleGainRamp,
    cancelGainRamp,
    setGainImmediate,
    getGainValue,
    resumeContext,
    onCrossfadeComplete: (song) => {
      // Record the outgoing (just-finished) song before advancing
      const outgoingSong = currentSong;
      const outgoingSongId = currentSongIdRef.current;
      const activeDeck = getActiveDeck();
      // Use the snapshot for playback position — the deck may already be
      // loaded with the next song's audio during crossfade.
      const snapshot = playbackSnapshotRef.current;
      const outgoingPlayDuration = snapshot.songId === outgoingSongId ? snapshot.currentTime : activeDeck?.currentTime;
      const outgoingSongDuration = snapshot.songId === outgoingSongId ? snapshot.duration : activeDeck?.duration;
      if (outgoingSong && outgoingSongId) {
        scrobbleSong(outgoingSongId, true)
          .then(() => {
            queryClient.invalidateQueries({ queryKey: ['most-played-songs'] });
            queryClient.invalidateQueries({ queryKey: ['top-artists'] });
          })
          .catch(console.error);
        recordListeningHistory(
          outgoingSong,
          outgoingSongId,
          outgoingPlayDuration,
          outgoingSongDuration,
          // Not user-initiated — this is a natural crossfade transition
        );
      }
      currentSongIdRef.current = song.id;
      hasScrobbledRef.current = false;
      scrobbleThresholdReachedRef.current = false;
      nextSong();

      // Queue mutations during the crossfade (addToQueueNext, AI DJ insertions,
      // removals) and user-initiated skips mid-crossfade can both shift the
      // playing song off of currentSongIndex+1. Reconcile against the deck's
      // real song so the UI never shows the wrong "now playing" after a
      // transition.
      useAudioStore.getState().syncIndexToActiveSong(song.id);
    },
    onCrossfadeAbort: (song, isLoadFailure) => {
      if (song) {
        const state = useAudioStore.getState();
        const activeDeck = getActiveDeck();
        const songHasEnded = activeDeck && activeDeck.duration > 0 &&
          (activeDeck.currentTime >= activeDeck.duration - 0.5 || activeDeck.ended);

        // Only evict when the song genuinely can't load. Autoplay-policy rejects
        // or user pauses leave the song in the queue so useSongLoader can retry;
        // its own 10s timeout handles truly broken files.
        if (isLoadFailure) {
          const nextIndex = state.currentSongIndex + 1;
          if (nextIndex < state.playlist.length && state.playlist[nextIndex]?.id === song.id) {
            const songName = song.name || song.title || 'Unknown';
            console.log(`[XFADE] Removing unavailable song "${songName}" from queue (index ${nextIndex})`);
            toast.warning(`Skipped "${songName}" — unavailable`);
            state.removeFromQueue(nextIndex);
          }
        }

        if (songHasEnded) {
          console.log(`[XFADE] Crossfade aborted & song ended — advancing to next`);
          // Record the outgoing song: onEnded will be suppressed by the
          // abort cooldown below, so this is our only chance to scrobble it.
          const outgoingSong = currentSong;
          const outgoingSongId = currentSongIdRef.current;
          const snapshot = playbackSnapshotRef.current;
          const outgoingPlayDuration = snapshot.songId === outgoingSongId ? snapshot.currentTime : activeDeck?.currentTime;
          const outgoingSongDuration = snapshot.songId === outgoingSongId ? snapshot.duration : activeDeck?.duration;
          if (outgoingSong && outgoingSongId && !hasScrobbledRef.current) {
            hasScrobbledRef.current = true;
            scrobbleSong(outgoingSongId, true)
              .then(() => {
                queryClient.invalidateQueries({ queryKey: ['most-played-songs'] });
                queryClient.invalidateQueries({ queryKey: ['top-artists'] });
              })
              .catch(console.error);
            recordListeningHistory(outgoingSong, outgoingSongId, outgoingPlayDuration, outgoingSongDuration);
          }
          hasScrobbledRef.current = false;
          scrobbleThresholdReachedRef.current = false;
          // Cooldown is stamped inside useCrossfade's abortCrossfade — no
          // need to re-stamp here.
          nextSong();
        } else {
          console.log(`[XFADE] Crossfade aborted but song still playing — will advance naturally`);
        }
      }
    },
    canPlayHandlerRef,
    errorHandlerRef,
    setActiveDeck,
  });

  // Stall recovery hook (uses shared crossfadeInProgressRef)
  const {
    recoveryAttemptRef,
    lastProgressTimeRef,
    lastProgressValueRef,
    attemptStallRecovery,
    resetRecoveryState,
  } = useStallRecovery({
    getActiveDeck,
    crossfadeInProgressRef, // Now properly shared
    onMaxAttemptsReached: nextSong,
    enabled: !nativeAudio,
    resumeContext,
  });

  // Fetch feedback for current song
  const { data: feedbackData } = useSongFeedback(currentSong ? [currentSong.id] : []);

  // Determine if song is liked based on server state
  const isLiked = useMemo(() => {
    if (!currentSong?.id) return false;
    // Heart reflects the library star signal (`liked`), not thumbs feedback.
    return feedbackData?.liked?.includes(currentSong.id) ?? false;
  }, [feedbackData?.liked, currentSong?.id]);

  // Like/unlike mutation with optimistic cache update. Takes the song so a
  // lock-screen Like (#617) can star the song it was tapped for, which may no
  // longer be the current one.
  type LikeTarget = { id: string; artist?: string; title?: string; name?: string };
  const { mutate: likeMutate, mutateAsync: likeMutateAsync, isPending: isLikePending } = useMutation({
    mutationFn: async ({ song, liked }: { song: LikeTarget; liked: boolean }) => {
      setAIUserActionInProgress(true);

      const payload = {
        songId: song.id,
        songArtistTitle: formatArtistTitle(song.artist ?? '', song.title || song.name || ''),
        feedbackType: liked ? 'thumbs_up' : 'thumbs_down',
        source: 'library',
      };

      const response = await fetch('/api/recommendations/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok && response.status !== 409) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || `Failed to update feedback (${response.status})`);
      }

      return liked;
    },
    onMutate: async ({ song, liked }) => {
      // Optimistically update the feedback cache so the heart icon fills immediately
      const feedbackQueryKey = queryKeys.feedback.songs([song.id]);
      await queryClient.cancelQueries({ queryKey: feedbackQueryKey });
      const previous = queryClient.getQueryData(feedbackQueryKey);
      // Optimistically update the `liked` (star) set so the heart fills immediately.
      queryClient.setQueryData(feedbackQueryKey, (old: { feedback?: Record<string, string>; liked?: string[] } | undefined) => ({
        feedback: old?.feedback ?? {},
        liked: liked ? [song.id] : [],
      }));
      return { previous, feedbackQueryKey };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.feedback.all() });
      // No success toast: the heart animation is the feedback (#278).
      // Cross-device propagation is server-authoritative now: the like endpoint
      // (setSongLiked) broadcasts feedback_update to all devices. No client emit.
    },
    onError: (error: Error, _vars, context) => {
      // Revert optimistic update on error
      if (context?.feedbackQueryKey) {
        queryClient.setQueryData(context.feedbackQueryKey, context.previous);
      }
      console.error('Like/unlike error:', error);
      toast.error('Failed', { description: error.message });
    },
    onSettled: () => {
      setTimeout(() => setAIUserActionInProgress(false), 1000);
    },
  });

  // The like/unlike the user just made, so the heart animates only for their
  // own tap — not when an already-liked song starts or a like syncs in.
  const [likeEffectState, setLikeEffectState] = useState<(LikeEffect & { songId: string }) | null>(null);
  const likeEffect = likeEffectState && currentSong && likeEffectState.songId === currentSong.id
    ? likeEffectState
    : null;

  const handleToggleLike = useCallback(() => {
    if (!currentSong || isLikePending) return;
    const kind = isLiked ? 'unlike' : 'like';
    haptic(kind === 'like' ? 'success' : 'light');
    setLikeEffectState((prev) => ({ kind, key: (prev?.key ?? 0) + 1, songId: currentSong.id }));
    likeMutate({ song: currentSong, liked: !isLiked });
  }, [currentSong, isLikePending, isLiked, likeMutate]);

  // Like / Unlike from the iPhone lock screen (#617): same path as the heart,
  // for the song it was tapped for (possibly minutes ago, while JS was paused).
  // Resolves once saved, so native keeps the tap (and it is retried) until then.
  const handleRemoteLike = useCallback((song: { id: string; title: string; artist: string }, liked: boolean) => {
    if (song.id === currentSong?.id) {
      setLikeEffectState((prev) => ({ kind: liked ? 'like' : 'unlike', key: (prev?.key ?? 0) + 1, songId: song.id }));
    }
    return likeMutateAsync({ song, liked });
  }, [currentSong?.id, likeMutateAsync]);

  // Listen for cross-device feedback updates (likes from other devices)
  useEffect(() => {
    const handler = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.feedback.all() });
    };
    window.addEventListener('playback-feedback-update', handler);
    return () => window.removeEventListener('playback-feedback-update', handler);
  }, [queryClient]);

  // Reset recovery attempts when song changes
  useEffect(() => {
    resetRecoveryState();
    // A song change while a crossfade is in flight (incl. its warmup) means the
    // user picked something else: run the full abort BEFORE flipping the flag,
    // or the ramps keep running and useSongLoader loads the new song onto the
    // outgoing deck as it fades to 0 (#296). A no-op after a normal completion
    // or a failure abort, which have already cleared the in-flight crossfade.
    cancelCrossfade('song changed');
    resetCrossfadeState();
  }, [currentSongIndex, resetRecoveryState, cancelCrossfade, resetCrossfadeState]);

  // Load song on the active deck
  const loadSong = useCallback((song: Song | null) => {
    const audio = getActiveDeck();
    if (audio && song) {
      // The same song is already downloading on this deck and hasn't started (#422): loading it
      // again would throw away what has arrived. Keep the download; the deck's canplay still fires.
      if (audio.getAttribute('src') === song.url && audio.currentTime < 1 && isStillDownloading(audio, song.id)) {
        currentSongIdRef.current = song.id;
        console.log(`[XFADE] loadSong skipped on deck ${activeDeckRef.current}: this song is still downloading`);
        return;
      }
      clearCrossfade();
      // Outside a crossfade the deck we load onto must be audible and the
      // other silent — backstop for a deck left at gain 0 (#296).
      if (!crossfadeInProgressRef.current) {
        const label = activeDeckRef.current;
        setGainImmediate(label, 1);
        setGainImmediate(label === 'A' ? 'B' : 'A', 0);
      }
      audio.src = song.url;
      audio.load();
      setCurrentTime(0);
      // Use the song's metadata duration immediately so the UI doesn't flash
      // the old song's duration. The durationchange event will correct it
      // once the audio element has loaded the new file's actual duration.
      setDuration(song.duration || 0);
      hasScrobbledRef.current = false;
      scrobbleThresholdReachedRef.current = false;
      currentSongIdRef.current = song.id;
      // Reset snapshot for the new song so stale data isn't carried over
      playbackSnapshotRef.current = { currentTime: 0, duration: song.duration || 0, songId: song.id };
      resetCrossfadeState();
      console.log(`[XFADE] loadSong called on deck ${activeDeckRef.current}`);
    }
  }, [setCurrentTime, setDuration, getActiveDeck, clearCrossfade, resetCrossfadeState, activeDeckRef, setGainImmediate]);

  // Player controls
  const togglePlayPause = useCallback(() => {
    if (nativeAudio) {
      // The native engine follows store.isPlaying (useNativeAudioEngine).
      if (isPlaying) markUserPause();
      setIsPlaying(!isPlaying);
      return;
    }
    const audio = getActiveDeck();
    if (audio) {
      if (isPlaying) {
        audio.pause();
        markUserPause();
      } else {
        setIsLoading(true);

        // Initialize Web Audio graph on first user gesture
        if (!webAudioInitialized && deckARef.current && deckBRef.current) {
          initializeGraph(deckARef.current, deckBRef.current);
          // Set master volume to match current store volume
          setMasterVolume(volume);
        }
        resumeContext();
        // Another app may have taken the audio while we were away, leaving a
        // 'running' context with dead output: bounce it inside this tap (#451)
        kickOutput();

        // Prime the inactive deck against autoplay policy. Browsers require
        // a user gesture on each HTMLAudioElement before .play() can run
        // autonomously; without this, every crossfade's inactiveDeck.play()
        // is rejected with NotAllowedError and the ramp never starts.
        // PWA visibility loss can revoke prior authorization, so re-prime on
        // every user-initiated play rather than just on first gesture.
        const inactive = getInactiveDeck();
        if (inactive && inactive !== audio) {
          const originalSrc = inactive.getAttribute('src');
          // A play() on an element with no src resolves immediately on some
          // browsers but still registers the gesture. Using a silent data URL
          // is the safest portable prime.
          if (!originalSrc) {
            inactive.src = SILENT_AUDIO_DATA_URL;
          }
          inactive.play()
            .then(() => {
              inactive.pause();
              // Restore clean state — only strip the silent source we just set.
              if (!originalSrc) {
                inactive.removeAttribute('src');
                inactive.load();
              }
            })
            .catch(() => {
              // Priming is best-effort; don't block the active deck's play.
            });
        }

        // Resume-from-saved-position: after a hard refresh the WS hello
        // populates store.currentTime but the freshly-loaded deck is at 0.
        // If the deck hasn't been seeked yet AND the store has a meaningful
        // saved position, seed the deck so play() starts where the user
        // left off instead of jumping to 0:00.
        const storeTime = useAudioStore.getState().currentTime;
        if (audio.currentTime < 0.5 && storeTime > 0.5) {
          console.log(`▶️ [PLAY] Seeding deck to saved position ${storeTime.toFixed(1)}s`);
          try {
            audio.currentTime = storeTime;
          } catch {
            // Metadata may not be loaded yet; one-shot listener applies it.
            const onMeta = () => {
              try { audio.currentTime = storeTime; } catch { /* ignore */ }
              audio.removeEventListener('loadedmetadata', onMeta);
            };
            audio.addEventListener('loadedmetadata', onMeta);
          }
        }

        audio.play().catch((e) => {
          setIsLoading(false);
          console.error('Play failed:', e);
        }).finally(() => setIsLoading(false));
      }
      setIsPlaying(!isPlaying);
    }
  }, [nativeAudio, isPlaying, setIsPlaying, markUserPause, getActiveDeck, getInactiveDeck, webAudioInitialized, deckARef, deckBRef, initializeGraph, setMasterVolume, volume, resumeContext, kickOutput]);

  // Sleep timer (#171): pause when the armed timer expires. Uses an absolute
  // timestamp (survives backgrounding/lock) and re-checks on visibility so a
  // throttled background interval can't overshoot. Reuses togglePlayPause so
  // the pause goes through the exact same path as tapping pause.
  useEffect(() => {
    if (sleepExpiresAt == null) return;
    const check = () => {
      if (Date.now() < sleepExpiresAt) return;
      const wasPlaying = useAudioStore.getState().isPlaying;
      console.log(
        `😴 [SLEEP] timer expired (mode=${useSleepTimer.getState().mode}) — ${wasPlaying ? 'pausing playback' : 'already paused, clearing'}`
      );
      if (wasPlaying) togglePlayPause();
      clearSleepTimer();
    };
    const id = setInterval(check, 1000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') check();
    };
    document.addEventListener('visibilitychange', onVisibility);
    check(); // handle the case where we resumed already past expiry
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [sleepExpiresAt, togglePlayPause, clearSleepTimer]);

  const seek = useCallback((time: number) => {
    if (nativeAudio) {
      if (isNaN(time) || !isFinite(time)) return;
      void NativeAudio.seek({ positionSec: Math.max(0, time) });
      setCurrentTime(time);
      placePicked();
      return;
    }
    const audio = getActiveDeck();
    if (audio && !isNaN(time) && isFinite(time)) {
      audio.currentTime = time;
      setCurrentTime(time);
      placePicked();
      // A user seek fetches the new range itself, so recovery starts fresh —
      // otherwise a stale count (it only resets past the old stall point)
      // would make the next stall jump straight to a reload or a skip.
      recoveryAttemptRef.current = 0;
    }
  }, [nativeAudio, setCurrentTime, getActiveDeck, recoveryAttemptRef]);

  // --- Remote control wrappers ---
  // When this device is NOT the active player (another device is playing),
  // transport controls (play/pause/skip) should send a remote command via WS
  // to the active player instead of modifying local state. The active player
  // receives the command in handleIncomingMessage → 'remote_command' case and
  // executes the action (e.g., store.nextSong()), then broadcasts its updated
  // state back to all devices. Without this, skip/prev on a non-playing device
  // only updates local state — the playing device ignores the state sync
  // because it considers itself authoritative (applyServerState guard).
  const isRemoteControlMode = isRemotePlaying && !isPlaying;

  const remoteAwareNext = useCallback(() => {
    if (speakerMode) {
      void controlSpeaker('next');
    } else if (isRemoteControlMode) {
      sendRemoteCommand('next');
    } else {
      handleNextSong();
    }
  }, [speakerMode, isRemoteControlMode, handleNextSong]);

  // Back on a song that's past the first few seconds restarts it; a second press goes back a song.
  const restartOrPrevious = useCallback(() => {
    const audio = nativeAudio ? null : getActiveDeck();
    const position = audio ? audio.currentTime : useAudioStore.getState().currentTime;
    if (shouldRestartOnPrevious(position)) seek(0);
    else previousSong();
  }, [nativeAudio, getActiveDeck, seek, previousSong]);

  // Back pressed on another device that's controlling this one (usePlaybackSync 'previous')
  useEffect(() => {
    const onRestart = () => seek(0);
    window.addEventListener(RESTART_CURRENT_EVENT, onRestart);
    return () => window.removeEventListener(RESTART_CURRENT_EVENT, onRestart);
  }, [seek]);

  const remoteAwarePrevious = useCallback(() => {
    if (speakerMode) {
      void controlSpeaker('previous');
    } else if (isRemoteControlMode) {
      sendRemoteCommand('previous');
    } else {
      restartOrPrevious();
    }
  }, [speakerMode, isRemoteControlMode, restartOrPrevious]);

  useAIDJRefill({ enabled: !nativeAudio });

  // iOS native playback engine (no-op on the web).
  useNativeAudioEngine({
    enabled: nativeAudio,
    currentSongIdRef, playbackSnapshotRef,
    scrobbleThresholdReachedRef, hasScrobbledRef,
    setIsLoading, queryClient, recordListeningHistory,
    onRemoteNext: remoteAwareNext,
    onRemotePrevious: remoteAwarePrevious,
    remoteSkipsNative: !speakerMode && !isRemoteControlMode,
    currentLike: currentSong && feedbackData ? { songId: currentSong.id, liked: isLiked } : undefined,
    onRemoteLike: handleRemoteLike,
  });

  const remoteAwareTogglePlayPause = useCallback(() => {
    if (speakerMode) {
      void controlSpeaker(isRemotePlaying ? 'pause' : 'play');
    } else if (isRemoteControlMode) {
      // Remote device is playing and we want to pause it
      sendRemoteCommand('pause');
    } else if (!isPlaying && remoteDevice?.isPlaying) {
      // Remote device is playing, local wants to take over — use normal
      // togglePlayPause which triggers playback takeover via timestamp logic
      togglePlayPause();
    } else {
      togglePlayPause();
    }
  }, [speakerMode, isRemotePlaying, isRemoteControlMode, isPlaying, remoteDevice?.isPlaying, togglePlayPause]);

  // Slider drags fire continuously; send the speaker only the settled value.
  const speakerVolumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changeVolume = useCallback((newVolume: number) => {
    const clampedVolume = Math.max(0, Math.min(1, newVolume));
    setVolume(clampedVolume);
    if (speakerMode) {
      if (speakerVolumeTimerRef.current) clearTimeout(speakerVolumeTimerRef.current);
      speakerVolumeTimerRef.current = setTimeout(() => {
        void controlSpeaker('volume', Math.round(clampedVolume * 100));
      }, 250);
      return;
    }
    // Use Web Audio masterGain when available, fall back to element.volume
    if (webAudioInitialized) {
      setMasterVolume(clampedVolume);
    } else {
      const activeDeck = getActiveDeck();
      if (activeDeck) {
        activeDeck.volume = clampedVolume;
      }
    }
  }, [speakerMode, setVolume, getActiveDeck, webAudioInitialized, setMasterVolume]);

  // Audio event listeners for BOTH decks (extracted hook)
  useDeckEventHandlers({
    deckARef, deckBRef, activeDeckRef, setActiveDeck: setActiveDeckAudible,
    crossfadeInProgressRef, crossfadeAbortedAtRef,
    currentSongIdRef, playbackSnapshotRef,
    scrobbleThresholdReachedRef, hasScrobbledRef,
    lastProgressTimeRef, lastProgressValueRef,
    setCurrentTime, setDuration, setIsLoading,
    nextSong, currentSong, currentSongIndex, playlist, volume,
    startCrossfade, attemptStallRecovery,
    webAudioInitialized, setMasterVolume, getActiveDeck,
    queryClient, recordListeningHistory,
  });


  // Load song when it changes (extracted hook)
  useSongLoader({
    playlist: playlist as Song[],
    currentSongIndex, getActiveDeck, loadSong, setActiveDeck: setActiveDeckAudible,
    crossfadeInProgressRef, crossfadeJustCompletedRef,
    deckARef, deckBRef, activeDeckRef,
    lastProgressTimeRef, lastProgressValueRef,
    currentSongIdRef, playbackSnapshotRef,
    hasScrobbledRef, scrobbleThresholdReachedRef,
    canPlayHandlerRef, errorHandlerRef,
    ensureGraphInitializedRef, consecutiveFailuresRef,
    setIsPlaying, setIsLoading,
    setCurrentTime, clearCrossfade,
    enabled: !nativeAudio,
  });


  // Cleanup listeners on unmount
  useEffect(() => {
    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    return () => {
      [deckA, deckB].forEach(audio => {
        if (audio) {
          if (canPlayHandlerRef.current) {
            audio.removeEventListener('canplay', canPlayHandlerRef.current);
          }
          if (errorHandlerRef.current) {
            audio.removeEventListener('error', errorHandlerRef.current);
          }
        }
      });
      clearCrossfade();
    };
  }, [deckARef, deckBRef, clearCrossfade]);

  // Use extracted hooks
  useMediaSession({
    currentSong,
    getActiveDeck,
    deckARef,
    deckBRef,
    activeDeckRef,
    crossfadeInProgressRef,
    setGainImmediate,
    resumeContext,
    onPreviousTrack: remoteAwarePrevious,
    onNextTrack: remoteAwareNext,
    enabled: !nativeAudio,
  });

  // Button tooltips name the key that does the same thing (#285).
  const likeLabel = withShortcut(isLiked ? 'Unlike' : 'Like', 'like');
  const playPauseLabel = withShortcut(isPlaying || isRemoteControlMode ? 'Pause' : 'Play', 'playPause');
  const muteLabel = withShortcut(volume > 0 ? 'Mute' : 'Unmute', 'mute');

  usePlayerKeyboardShortcuts({
    togglePlayPause: remoteAwareTogglePlayPause,
    seek,
    changeVolume,
    toggleLike: handleToggleLike,
    toggleShuffle,
    currentTime,
    duration,
    volume,
  });

  usePlaybackStateSync({
    deckARef,
    deckBRef,
    activeDeckRef,
    isPlaying,
    getActiveDeck,
    checkAndResumeAudioContext: resumeContext,
    attemptStallRecovery,
    lastProgressTimeRef,
    lastProgressValueRef,
    setActiveDeck: setActiveDeckAudible,
    currentSongIdRef,
    crossfadeInProgressRef,
    enabled: !nativeAudio,
  });

  // SAFETY: Periodic check that the inactive deck isn't playing unexpectedly.
  // Catches edge cases where crossfade abort or desync correction fails
  // to properly stop the outgoing deck.
  useEffect(() => {
    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    if (!deckA || !deckB) return;

    const safetyInterval = setInterval(() => {
      const activeDeckLabel = activeDeckRef.current;
      const inactive = activeDeckLabel === 'A' ? deckB : deckA;
      const inactiveDeckLabel: 'A' | 'B' = activeDeckLabel === 'A' ? 'B' : 'A';

      // Skip during crossfade or active stall recovery (recovery may have
      // just swapped activeDeckRef, leaving the old deck mid-operation)
      if (crossfadeInProgressRef.current) return;
      if (recoveryAttemptRef.current > 0) return;

      if (!inactive.paused && hasRealSong(inactive)) {
        console.warn(`[SAFETY] Deck ${inactiveDeckLabel} playing unexpectedly — stopping`);
        inactive.pause();
        inactive.currentTime = 0;
        setGainImmediate(inactiveDeckLabel, 0);
      }
    }, 10000);

    return () => clearInterval(safetyInterval);
  }, [deckARef, deckBRef, activeDeckRef, crossfadeInProgressRef, setGainImmediate, recoveryAttemptRef]);

  // Debug logging effect (only active when localStorage.debug=true)
  useEffect(() => {
    if (typeof window === 'undefined' || localStorage.getItem('debug') !== 'true') {
      return;
    }

    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    if (!deckA || !deckB) return;

    const networkStateMap: Record<number, string> = {
      0: 'EMPTY', 1: 'IDLE', 2: 'LOADING', 3: 'NO_SOURCE'
    };
    const readyStateMap: Record<number, string> = {
      0: 'NOTHING', 1: 'METADATA', 2: 'CURRENT', 3: 'FUTURE', 4: 'ENOUGH'
    };

    const logAudioState = (event: string, deck: 'A' | 'B', audio: HTMLAudioElement) => {
      console.log(`🔊 [${event}] Deck ${deck} | paused=${audio.paused} network=${networkStateMap[audio.networkState]} ready=${readyStateMap[audio.readyState]} time=${audio.currentTime.toFixed(1)} src=${audio.src ? 'SET' : 'NONE'}`);
    };

    const events = ['play', 'pause', 'playing', 'waiting', 'stalled', 'suspend', 'abort', 'emptied', 'error', 'ended', 'canplay', 'canplaythrough', 'loadstart', 'loadeddata', 'loadedmetadata'];

    const createHandler = (deck: 'A' | 'B', audio: HTMLAudioElement) => (e: Event) => {
      logAudioState(e.type.toUpperCase(), deck, audio);
      if (e.type === 'error' && audio.error) {
        console.error(`❌ [ERROR] Deck ${deck} code=${audio.error.code} msg=${audio.error.message}`);
      }
    };

    const handlerA = createHandler('A', deckA);
    const handlerB = createHandler('B', deckB);

    events.forEach(evt => {
      deckA.addEventListener(evt, handlerA);
      deckB.addEventListener(evt, handlerB);
    });

    const handleOnline = () => {
      console.log('🌐 [NETWORK] Online');
      const active = getActiveDeck();
      if (!active) return;

      if (isPlaying && active.paused) {
        if (active.readyState >= 2) {
          console.log('🌐 [NETWORK] Resuming playback after reconnect');
          ensureGraphInitializedRef.current();
          active.play().catch(console.error);
        } else if (isStillDownloading(active)) {
          // Back online with the download still going (#422): a reload would start it over.
          console.log('🌐 [NETWORK] Online again, deck still downloading - leaving it');
        } else if (active.src && !active.src.startsWith('data:')) {
          const savedTime = active.currentTime;
          console.log(`🌐 [NETWORK] Reloading audio from ${savedTime.toFixed(1)}s`);
          active.load();
          active.currentTime = savedTime;
        }
      }
    };
    const handleOffline = () => console.log('🌐 [NETWORK] Offline');
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    console.log('🔧 [DEBUG] Audio debug logging enabled');
    logAudioState('INIT', 'A', deckA);
    logAudioState('INIT', 'B', deckB);

    // Periodic state logging + inactive deck safety check
    const stateInterval = setInterval(() => {
      const active = getActiveDeck();
      const activeDeckLabel = activeDeckRef.current;

      if (active) {
        console.log(`📊 [STATE] Deck ${activeDeckLabel} | playing=${!active.paused} time=${active.currentTime.toFixed(1)}/${active.duration?.toFixed(1) || '?'}`);
      }
    }, 10000);

    return () => {
      clearInterval(stateInterval);
      events.forEach(evt => {
        deckA.removeEventListener(evt, handlerA);
        deckB.removeEventListener(evt, handlerB);
      });
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [getActiveDeck, isPlaying, deckARef, deckBRef, activeDeckRef, crossfadeInProgressRef]);

  if (!currentSong) return null;

  const progressPercent = displayDuration > 0 ? (displayCurrentTime / displayDuration) * 100 : 0;

  return (
    <>
      {/* Mobile Layout */}
      <div className={cn(
        "md:hidden px-3 py-2",
        // glass: the card carries the view-transition name (see AppLayout) so its blur samples the page
        glass ? "glass-surface mx-2 mb-2 flex flex-col gap-2 rounded-[22px] px-3.5 pt-3 pb-2.5 [view-transition-name:player-bar]" : "space-y-2",
      )}>
        {/* Progress: a slider on top, or (glass) a waveform under the song row */}
        <div className={cn("flex items-center gap-2", glass && "order-last")}>
          <span className={cn("text-[10px] font-mono w-8 text-right", showRemoteTime ? "text-green-500" : "text-muted-foreground")}>
            {formatTime(displayCurrentTime)}
          </span>
          {glass ? (
            <Waveform
              seed={currentSong.id}
              current={displayCurrentTime}
              duration={displayDuration}
              onSeek={seek}
              disabled={showRemoteTime}
              playedClassName={showRemoteTime ? "bg-green-500" : "bg-primary"}
              className="flex-1"
            />
          ) : (
            <Slider
              value={[isFinite(displayCurrentTime) ? displayCurrentTime : 0]}
              max={isFinite(displayDuration) && displayDuration > 0 ? displayDuration : 100}
              step={0.1}
              onValueChange={([newValue]) => seek(newValue)}
              className={cn("flex-1 h-1", showRemoteTime && "[&_[data-slot=slider-range]]:bg-green-500 [&_[data-slot=slider-thumb]]:border-green-500")}
              disabled={showRemoteTime}
            />
          )}
          <span className={cn("text-[10px] font-mono w-8", showRemoteTime ? "text-green-500" : "text-muted-foreground")}>
            -{formatTime(Math.max(0, displayDuration - displayCurrentTime))}
          </span>
          {glass && (
            // Glass UI: the queue lives in the player instead of a floating button
            <button
              type="button"
              onClick={toggleQueuePanel}
              aria-label={`Queue${upcomingCount > 0 ? `, ${upcomingCount} up next` : ''}`}
              className="relative grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground [-webkit-tap-highlight-color:transparent] active:bg-foreground/10"
            >
              <ListMusic className="h-4 w-4" />
              {upcomingCount > 0 && (
                <span aria-hidden className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground">
                  {upcomingCount > 99 ? '99+' : upcomingCount}
                </span>
              )}
            </button>
          )}
          {collapseButton}
        </div>

        {/* Main row: Album art, song info, controls */}
        <div className="flex items-center gap-3">
          {/* Small Album Artwork */}
          <div className={cn(
            "flex items-center gap-3 min-w-0 flex-1 rounded-lg transition-all",
            showRemoteTime && "ring-1 ring-green-500/60 bg-green-500/5 px-2 py-1"
          )}>
            <div onClick={() => openFullscreen()} className="cursor-pointer relative group/art" style={{ viewTransitionName: showFullscreen ? undefined : 'np-art' }}>
              {glass ? (
                <MiniVinyl
                  songId={currentSong.id}
                  albumId={currentSong.albumId}
                  artist={currentSong.artist}
                  playing={isPlaying || isRemotePlaying}
                />
              ) : (
                <AlbumArt
                  albumId={currentSong.albumId}
                  songId={currentSong.id}
                  artist={currentSong.artist}
                  size="md"
                  isPlaying={isPlaying || isRemotePlaying}
                />
              )}
              {/* Tap indicator — subtle expand icon */}
              <div className="absolute inset-0 flex items-center justify-center bg-black/0 group-active/art:bg-black/30 transition-colors rounded-md">
                <Maximize2 className="h-3 w-3 text-white/0 group-active/art:text-white/80 transition-colors" />
              </div>
            </div>

            {/* Song Info — two lines, title over artist (same as the playlist rows, #454).
                Each line is its own block so it truncates on its own. */}
            <div className="min-w-0 flex-1">
              <div className={cn("text-sm leading-tight truncate", showRemoteTime && "text-green-500")}>
                {currentSong.artistId && currentSong.albumId ? (
                  <Link
                    to="/library/artists/$id/albums/$albumId"
                    params={{ id: currentSong.artistId!, albumId: currentSong.albumId }}
                    className="font-display font-semibold active:text-primary transition-colors"
                    onClick={(e) => e.stopPropagation()}
                    title="View album"
                  >
                    {currentSong.name || currentSong.title}
                  </Link>
                ) : (
                  <span
                    className="font-display font-semibold active:text-primary transition-colors"
                    onClick={() => openFullscreen()}
                  >
                    {currentSong.name || currentSong.title}
                  </span>
                )}
              </div>
              <div className={cn("text-xs leading-tight truncate mt-0.5", showRemoteTime ? "text-green-500/70" : "text-muted-foreground")}>
                {currentSong.artistId ? (
                  <Link
                    to="/library/artists/$id"
                    params={{ id: currentSong.artistId! }}
                    className="active:text-primary transition-colors"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {currentSong.artist || 'Unknown'}
                  </Link>
                ) : (
                  <span>{currentSong.artist || 'Unknown'}</span>
                )}
              </div>
              {showRemoteTime && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    // Mobile and desktop bars both render this (one hidden) —
                    // anchor to the one tapped, not the hidden 0×0 copy.
                    devicePickerTriggerRef.current = e.currentTarget;
                    setDevicePickerOpen(!showDevicePicker);
                  }}
                  className="flex items-center gap-1 text-[10px] text-green-500/60 mt-0.5 hover:text-green-500 transition-colors"
                  aria-label="Switch playback device"
                >
                  <RemoteDeviceIcon className="h-2.5 w-2.5" />
                  <span className="truncate">{remoteDeviceLabel}</span>
                </button>
              )}
            </div>
          </div>

          {/* Compact Controls */}
          <div className="flex items-center gap-1">
            {speakerButton}
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={handleToggleLike}
              disabled={isLikePending}
              title={likeLabel}
              aria-label={likeLabel}
            >
              <LikeHeart liked={isLiked} effect={likeEffect} className="h-4 w-4" />
            </Button>

            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={remoteAwarePrevious}
              title="Previous"
              aria-label="Previous"
            >
              <SkipBack className="h-4 w-4" />
            </Button>

            <Button
              variant="default"
              size="sm"
              className="h-10 w-10 p-0 rounded-full"
              onClick={remoteAwareTogglePlayPause}
              disabled={isLoading}
              title={playPauseLabel}
              aria-label={playPauseLabel}
            >
              {isLoading ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : isPlaying || isRemoteControlMode ? (
                <Pause className="h-5 w-5" />
              ) : (
                <Play className="h-5 w-5 ml-0.5" />
              )}
            </Button>

            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={remoteAwareNext}
              title="Next"
              aria-label="Next"
            >
              <SkipForward className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Desktop Layout */}
      <div className="hidden md:flex h-20 px-4 items-center gap-4 relative">
        {/* Progress bar - thin line at top */}
        <div className="absolute top-0 left-0 right-0 h-1 bg-muted">
          <div
            className={cn("h-full transition-all duration-100", showRemoteTime ? "bg-green-500" : "bg-primary")}
            style={{ width: `${progressPercent}%` }}
          />
        </div>

        {/* Left: Song Info */}
        <div className={cn(
          "flex items-center gap-3 w-72 min-w-0 rounded-lg transition-all",
          showRemoteTime && "ring-1 ring-green-500/60 bg-green-500/5 px-2 py-1 -ml-2"
        )}>
          {/* Mini Album Art — click to open fullscreen */}
          <div onClick={() => openFullscreen()} className="cursor-pointer" style={{ viewTransitionName: showFullscreen ? undefined : 'np-art' }}>
            <AlbumArt
              albumId={currentSong.albumId}
              songId={currentSong.id}
              artist={currentSong.artist}
              size="md"
              isPlaying={isPlaying || isRemotePlaying}
              className="rounded-md"
            />
          </div>
          {/* min-h-0 on the block links: styles.css gives touch-device links a 44px
              min-height, which stacked to 88px and pushed the title out of the
              80px bar (iPhone landscape uses this layout). */}
          <div className="min-w-0">
            {currentSong.artistId && currentSong.albumId ? (
              <Link
                to="/library/artists/$id/albums/$albumId"
                params={{ id: currentSong.artistId!, albumId: currentSong.albumId }}
                className={cn("font-display font-semibold truncate text-sm block min-h-0 hover:underline", showRemoteTime && "text-green-500")}
                title="View album"
              >
                {currentSong.name || currentSong.title}
              </Link>
            ) : (
              <p className={cn("font-display font-semibold truncate text-sm", showRemoteTime && "text-green-500")}>
                {currentSong.name || currentSong.title}
              </p>
            )}
            {currentSong.artistId ? (
              <Link
                to="/library/artists/$id"
                params={{ id: currentSong.artistId! }}
                className={cn("text-xs truncate block min-h-0 hover:underline", showRemoteTime ? "text-green-500/70" : "text-muted-foreground hover:text-foreground")}
              >
                {currentSong.artist || 'Unknown'}
              </Link>
            ) : (
              <p className={cn("text-xs truncate", showRemoteTime ? "text-green-500/70" : "text-muted-foreground")}>{currentSong.artist || 'Unknown'}</p>
            )}
            {showRemoteTime && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  devicePickerTriggerRef.current = e.currentTarget;
                  setDevicePickerOpen(!showDevicePicker);
                }}
                className="flex items-center gap-1 text-[10px] text-green-500/60 mt-0.5 hover:text-green-500 transition-colors"
                aria-label="Switch playback device"
              >
                <RemoteDeviceIcon className="h-2.5 w-2.5" />
                <span className="truncate">{remoteDeviceLabel}</span>
              </button>
            )}
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0 flex-shrink-0"
            onClick={handleToggleLike}
            disabled={isLikePending}
            title={likeLabel}
            aria-label={likeLabel}
          >
            <LikeHeart liked={isLiked} effect={likeEffect} className="h-4 w-4" />
          </Button>
          {/* Beside the song, where the "playing on" label appears once handed off. */}
          {speakerButton}
        </div>

        {/* Center: Controls + Progress */}
        <div className="flex-1 flex flex-col items-center justify-center max-w-2xl mx-auto gap-1">
          {/* Playback Controls */}
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className={cn(
                "h-8 w-8 p-0",
                isShuffled && "text-primary"
              )}
              onClick={toggleShuffle}
              title={withShortcut('Shuffle', 'shuffle')}
              aria-label={withShortcut('Shuffle', 'shuffle')}
            >
              <Shuffle className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={remoteAwarePrevious}
              title="Previous"
              aria-label="Previous"
            >
              <SkipBack className="h-4 w-4" />
            </Button>
            <Button
              variant="default"
              size="sm"
              className="h-10 w-10 p-0 rounded-full"
              onClick={remoteAwareTogglePlayPause}
              disabled={isLoading}
              title={playPauseLabel}
              aria-label={playPauseLabel}
            >
              {isLoading ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : isPlaying || isRemoteControlMode ? (
                <Pause className="h-5 w-5" />
              ) : (
                <Play className="h-5 w-5 ml-0.5" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={remoteAwareNext}
              title="Next"
              aria-label="Next"
            >
              <SkipForward className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={cn("h-8 w-8 p-0", repeatMode !== 'off' ? "text-primary" : "text-muted-foreground")}
              onClick={toggleRepeat}
              title={`Repeat: ${repeatMode}`}
            >
              {repeatMode === 'one' ? <Repeat1 className="h-4 w-4" /> : <Repeat className="h-4 w-4" />}
            </Button>
          </div>

          {/* Progress Bar */}
          <div className="flex items-center gap-2 w-full">
            <span className={cn("text-xs w-10 text-right font-mono", showRemoteTime ? "text-green-500" : "text-muted-foreground")}>
              {formatTime(displayCurrentTime)}
            </span>
            <Slider
              value={[isFinite(displayCurrentTime) ? displayCurrentTime : 0]}
              max={isFinite(displayDuration) && displayDuration > 0 ? displayDuration : 100}
              step={0.1}
              onValueChange={([newValue]) => seek(newValue)}
              className={cn("flex-1", showRemoteTime && "[&_[data-slot=slider-range]]:bg-green-500 [&_[data-slot=slider-thumb]]:border-green-500")}
              disabled={showRemoteTime}
            />
            <span className={cn("text-xs w-10 font-mono", showRemoteTime ? "text-green-500" : "text-muted-foreground")}>
              -{formatTime(Math.max(0, displayDuration - displayCurrentTime))}
            </span>
          </div>
        </div>

        {/* Right: Volume + Queue + AI DJ */}
        <div className="flex items-center gap-2 w-72 justify-end">
          <AIDJToggle compact />

          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0"
            onClick={() => {
              openFullscreen('lyrics');
            }}
            title="Show lyrics"
          >
            <MicVocal className="h-4 w-4" />
          </Button>

          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0"
            onClick={() => {
              openFullscreen('visualizer');
            }}
            title="Show visualizer"
          >
            <AudioWaveform className="h-4 w-4" />
          </Button>

          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={() => changeVolume(volume > 0 ? 0 : 0.5)}
              title={muteLabel}
              aria-label={muteLabel}
            >
              {volume > 0 ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            </Button>
            <Slider
              value={[volume * 100]}
              max={100}
              step={1}
              onValueChange={([newValue]) => changeVolume(newValue / 100)}
              className="w-24"
            />
          </div>

          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0"
            onClick={() => openFullscreen()}
          >
            <Maximize2 className="h-4 w-4" />
          </Button>
          {collapseButton}
        </div>
      </div>

      {/* Resume Playback Prompt (shown when another device is playing) */}
      <ResumePlaybackPrompt />

      {/* Dual-Deck Audio Elements for crossfade */}
      <audio ref={deckARef} preload="metadata" crossOrigin="anonymous" className="hidden" />
      <audio ref={deckBRef} preload="metadata" crossOrigin="anonymous" className="hidden" />

      {/* Fullscreen Now Playing — unified chassis (Phase C: art + lyrics + visualizer modes) */}
      <NowPlayingFullscreen
        isOpen={showFullscreen}
        onClose={closeFullscreen}
        onOpenAlbum={openAlbumFromFullscreen}
        onOpenArtist={openArtistFromFullscreen}
        skipSlide={fullscreenViaTransition}
        initialMode={fullscreenInitialMode}
        currentSong={currentSong}
        isPlaying={isPlaying}
        isLoading={isLoading}
        currentTime={displayCurrentTime}
        duration={displayDuration}
        isLiked={isLiked}
        isLikePending={isLikePending}
        likeEffect={likeEffect}
        isShuffled={isShuffled}
        repeatMode={repeatMode}
        analyserNode={
          nativeAudio
            ? // iOS app: AVPlayer bypasses Web Audio; native sends the sound instead (native-analyser.ts)
              (getNativeAnalyser() as unknown as AnalyserNode)
            : // eslint-disable-next-line react-hooks/refs -- analyser node identity is stable once created
              webAudioAnalyserRef.current
        }
        onTogglePlayPause={remoteAwareTogglePlayPause}
        onPrevious={remoteAwarePrevious}
        onNext={remoteAwareNext}
        onSeek={seek}
        onToggleLike={handleToggleLike}
        onToggleShuffle={toggleShuffle}
        onToggleRepeat={toggleRepeat}
        onOpenDevices={(el) => {
          devicePickerTriggerRef.current = el as HTMLButtonElement;
          setDevicePickerOpen(!showDevicePicker);
        }}
        deviceLabel={showRemoteTime ? remoteDeviceLabel : 'This phone'}
        deviceRemote={showRemoteTime}
        upNext={upcomingCount}
      />

      {/* Device Picker — rendered via portal */}
      {/* Glass UI phones: a bottom sheet, kept mounted so it can slide out. */}
      {glass && phone ? (
        <DevicePicker sheet open={showDevicePicker} onClose={() => setDevicePickerOpen(false)} />
      ) : (
        showDevicePicker && <DevicePicker onClose={() => setDevicePickerOpen(false)} triggerRef={devicePickerTriggerRef} />
      )}
    </>
  );
}
