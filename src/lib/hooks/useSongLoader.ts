import { useCallback, useEffect, useRef, useState } from 'react';
import { useAudioStore } from '@/lib/stores/audio';
import { scrobbleSong } from '@/lib/services/navidrome';
import { toast } from '@/lib/toast';
import { Song, type SetActiveDeckOptions } from './useDualDeckAudio';
import { handleAutoplayBlocked, isAutoplayBlocked } from '@/lib/utils/audio-unlock';
import { requestHandoffSeek, takePendingHandoffSeek } from '@/lib/services/playback-handoff';
import { isArriving } from '@/lib/utils/deck-download';

export interface UseSongLoaderOptions {
  playlist: Song[];
  currentSongIndex: number;
  getActiveDeck: () => HTMLAudioElement | null;
  loadSong: (song: Song | null) => void;
  setActiveDeck: (deck: 'A' | 'B', reason: string, opts?: SetActiveDeckOptions) => boolean;
  crossfadeInProgressRef: React.MutableRefObject<boolean>;
  crossfadeJustCompletedRef: React.MutableRefObject<boolean>;
  deckARef: React.RefObject<HTMLAudioElement | null>;
  deckBRef: React.RefObject<HTMLAudioElement | null>;
  activeDeckRef: React.MutableRefObject<'A' | 'B'>;
  lastProgressTimeRef: React.MutableRefObject<number>;
  lastProgressValueRef: React.MutableRefObject<number>;
  currentSongIdRef: React.MutableRefObject<string | null>;
  playbackSnapshotRef: React.MutableRefObject<{ currentTime: number; duration: number; songId: string | null }>;
  hasScrobbledRef: React.MutableRefObject<boolean>;
  scrobbleThresholdReachedRef: React.MutableRefObject<boolean>;
  canPlayHandlerRef: React.MutableRefObject<(() => void) | null>;
  errorHandlerRef: React.MutableRefObject<((e: Event) => void) | null>;
  ensureGraphInitializedRef: React.MutableRefObject<() => void>;
  consecutiveFailuresRef: React.MutableRefObject<number>;
  setIsPlaying: (v: boolean) => void;
  setIsLoading: (v: boolean) => void;
  setCurrentTime: (t: number) => void;
  clearCrossfade: () => void;
  /** false = this engine is off (the iOS native player owns playback). Default true. */
  enabled?: boolean;
}

/**
 * Why a song didn't load: an <audio> doesn't say. Without a sign-in or a connection the next one won't
 * load either. `song`: the server can't give it. `unclear`: it can, so the connection broke off, or this
 * browser can't play it.
 */
export async function whyNotLoaded(url: string): Promise<'song' | 'unclear' | 'signed out' | 'no connection'> {
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), 10_000); // a dead network may not say anything
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', cache: 'no-store', signal: giveUp.signal });
    void res.body?.cancel().catch(() => {});
    if (res.status === 401) return 'signed out';
    // A proxy's own page: the server is just starting again.
    if (res.status >= 502 && res.headers.get('content-type')?.includes('html')) return 'no connection';
    return res.ok ? 'unclear' : 'song';
  } catch {
    return 'no connection';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Handles loading songs onto the active deck when currentSongIndex changes.
 *
 * Extracted from PlayerBar to reduce component size. Handles:
 * - Normal song loading via loadSong
 * - Network recovery (browser reclaimed audio resources)
 * - Remount recovery (deck already has the song loaded)
 * - Rehydration recovery (page reload with saved position)
 * - Error handling with consecutive failure tracking
 * - Scrobble cleanup on song change
 */
export function useSongLoader({
  playlist,
  currentSongIndex,
  getActiveDeck,
  loadSong,
  setActiveDeck,
  crossfadeInProgressRef,
  crossfadeJustCompletedRef,
  deckARef,
  deckBRef,
  activeDeckRef,
  lastProgressTimeRef,
  lastProgressValueRef,
  currentSongIdRef,
  playbackSnapshotRef,
  hasScrobbledRef,
  scrobbleThresholdReachedRef,
  canPlayHandlerRef,
  errorHandlerRef,
  ensureGraphInitializedRef,
  consecutiveFailuresRef,
  setIsPlaying,
  setIsLoading,
  setCurrentTime,
  clearCrossfade,
  enabled = true,
}: UseSongLoaderOptions): void {
  // Track consecutive load timeouts separately from hard errors. Timeouts
  // usually mean the library/network is slow, not that songs are unavailable —
  // so we pause playback rather than nuking the queue.
  const consecutiveTimeoutsRef = useRef(0);

  // Runs from the start of a load, whatever happens to the queue meanwhile.
  const loadTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(loadTimeoutRef.current), []);

  // A song that didn't load while this device was paused: Play loads it once more.
  const notLoadedRef = useRef<string | null>(null);
  // One that broke off although the server has it, and when: it gets one more try, not a loop of them.
  const secondTryRef = useRef({ id: '', at: 0 });
  const [again, setAgain] = useState(0);
  const isPlaying = useAudioStore((s) => s.isPlaying);
  /** Load the current song once more, at its place. */
  const loadAgain = useCallback((id: string) => {
    const { playlist: queue, currentSongIndex: at, currentTime } = useAudioStore.getState();
    if (queue[at]?.id !== id) return;
    if (currentTime > 1) requestHandoffSeek({ songId: id, positionSec: currentTime });
    currentSongIdRef.current = null;
    setAgain((n) => n + 1);
  }, [currentSongIdRef]);
  useEffect(() => {
    const id = notLoadedRef.current;
    if (!enabled || !isPlaying || !id) return;
    notLoadedRef.current = null;
    loadAgain(id);
  }, [enabled, isPlaying, loadAgain]);

  useEffect(() => {
    if (!enabled) return;
    if (playlist.length > 0 && currentSongIndex >= 0 && currentSongIndex < playlist.length) {
      const song = playlist[currentSongIndex] as Song;
      const audio = getActiveDeck();

      // Skip if crossfade is in progress
      if (crossfadeInProgressRef.current) {
        console.log(`[XFADE] Skipping loadSong - crossfade in progress`);
        return;
      }

      // Skip if crossfade just completed
      if (crossfadeJustCompletedRef.current) {
        console.log(`[XFADE] Skipping loadSong - crossfade just completed`);
        return;
      }

      // Skip if song ID already matches AND audio actually has data loaded
      if (audio && song && currentSongIdRef.current === song.id) {
        if (audio.readyState > 0) {
          console.log(`[MOBILE] Skipping loadSong - already loaded`);
          return;
        }

        // On a slow connection there is nothing to play for a while (#422), but the deck isn't empty.
        if (isArriving(audio, { songId: song.id })) {
          console.log(`[NETWORK] Song ID matches and it is still on its way - leaving it`);
          return;
        }

        // Check if we have saved progress to recover to
        const storeState = useAudioStore.getState();
        const savedProgress = lastProgressValueRef.current > 0
          ? lastProgressValueRef.current
          : storeState.currentTime;

        // If no saved progress, this is a new song load (not recovery) - let loadSong handle it
        if (savedProgress <= 0) {
          console.log(`[NETWORK] Song ID matches but no saved progress - this is a new song load, skipping recovery`);
          // Fall through to normal loadSong path below
        } else {
          // RECOVERY: Browser reclaimed audio resources while tab was backgrounded
          const wasPlaying = storeState.isPlaying;
          console.log(`[NETWORK] Song ID matches but audio empty (readyState=${audio.readyState}) - recovering to ${savedProgress.toFixed(1)}s (wasPlaying=${wasPlaying})`);

          if (canPlayHandlerRef.current) {
            audio.removeEventListener('canplay', canPlayHandlerRef.current);
          }
          if (errorHandlerRef.current) {
            audio.removeEventListener('error', errorHandlerRef.current);
          }

          const recoveryCanPlay = () => {
            audio.removeEventListener('canplay', recoveryCanPlay);
            setIsLoading(false);
            // A transfer to this device handed over a fresher position (#584)
            const resumeAt = takePendingHandoffSeek(song.id) ?? savedProgress;
            if (resumeAt > 0) {
              audio.currentTime = resumeAt;
              // Update lastProgressValueRef so it has the correct position after recovery
              lastProgressValueRef.current = resumeAt;
              lastProgressTimeRef.current = Date.now();
            }
            if (wasPlaying) {
              ensureGraphInitializedRef.current();
              audio.play()
                .then(() => {
                  console.log(`[NETWORK] Recovery successful - resumed at ${resumeAt.toFixed(1)}s`);
                  setIsPlaying(true);
                })
                .catch(() => setIsPlaying(false));
            }
          };

          const recoveryError = (e: Event) => {
            const errorDeck = e.target as HTMLAudioElement;
            console.error('[NETWORK] Recovery audio load error:', errorDeck?.error);
            audio.removeEventListener('canplay', recoveryCanPlay);
            setIsLoading(false);
          };

          canPlayHandlerRef.current = recoveryCanPlay;
          errorHandlerRef.current = recoveryError;
          // Listeners are cleaned up via refs in the unmount effect
          // eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
          audio.addEventListener('canplay', recoveryCanPlay);
          // eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
          audio.addEventListener('error', recoveryError);
          setIsLoading(true);

          audio.src = song.url;
          audio.load();
          return;
        }
      }

      // REMOUNT RECOVERY: Check if either deck already has this song loaded
      const deckA = deckARef.current;
      const deckB = deckBRef.current;
      const deckAHasSong = deckA && !deckA.error && deckA.currentTime > 0 && deckA.src?.includes(song.id);
      const deckBHasSong = deckB && !deckB.error && deckB.currentTime > 0 && deckB.src?.includes(song.id);

      if (deckAHasSong || deckBHasSong) {
        const correctDeck = deckAHasSong ? 'A' : 'B';
        console.log(`[REMOUNT] Skipping loadSong - Deck ${correctDeck} already has this song`);
        currentSongIdRef.current = song.id;
        setActiveDeck(correctDeck, `remount-recovery: deck ${correctDeck} has song`, { bypassCooldown: true });
        return;
      }

      if (audio && song && currentSongIdRef.current !== song.id) {
        // Remove old handlers
        if (canPlayHandlerRef.current) {
          audio.removeEventListener('canplay', canPlayHandlerRef.current);
        }
        if (errorHandlerRef.current) {
          audio.removeEventListener('error', errorHandlerRef.current);
        }

        // REHYDRATION RECOVERY: On full page reload, _rehydratedCurrentTime holds
        // the persisted position before any effect overwrites it. If > 0, this is
        // a reload (not a user song change) — skip loadSong (which would setCurrentTime(0))
        // and instead set up the audio element directly with a canplay seek.
        const rehydratedTime = useAudioStore.getState()._rehydratedCurrentTime;
        if (rehydratedTime > 0) {
          // Clear immediately so this only fires once (not on subsequent song changes)
          useAudioStore.setState({ _rehydratedCurrentTime: 0 });

          const shouldResume = useAudioStore.getState().pendingPlaybackResume;
          console.log(`🔄 [REHYDRATION] Recovery path: seeking to ${rehydratedTime.toFixed(1)}s, resume=${shouldResume}`);

          const rehydrationCanPlay = () => {
            audio.removeEventListener('canplay', rehydrationCanPlay);
            setIsLoading(false);

            // Seek to the rehydrated position, clamped to actual duration
            if (rehydratedTime > 0 && isFinite(rehydratedTime)) {
              const seekTo = isFinite(audio.duration) && audio.duration > 0
                ? Math.min(rehydratedTime, audio.duration - 0.5)
                : rehydratedTime;
              audio.currentTime = seekTo;
              setCurrentTime(seekTo);
            }

            // Auto-resume if playback was active before unload
            if (shouldResume) {
              ensureGraphInitializedRef.current();
              audio.play()
                .then(() => {
                  setIsPlaying(true);
                  useAudioStore.setState({ pendingPlaybackResume: false });
                  console.log(`🔄 [REHYDRATION] Resumed playback at ${rehydratedTime.toFixed(1)}s`);
                })
                .catch(() => {
                  setIsPlaying(false);
                  useAudioStore.setState({ pendingPlaybackResume: false });
                });
            } else {
              useAudioStore.setState({ pendingPlaybackResume: false });
            }
          };

          const rehydrationError = (e: Event) => {
            const errorDeck = e.target as HTMLAudioElement;
            console.error('🔄 [REHYDRATION] Audio load error:', errorDeck?.error);
            audio.removeEventListener('canplay', rehydrationCanPlay);
            setIsLoading(false);
            useAudioStore.setState({ pendingPlaybackResume: false });
          };

          canPlayHandlerRef.current = rehydrationCanPlay;
          errorHandlerRef.current = rehydrationError;
          // eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
          audio.addEventListener('canplay', rehydrationCanPlay);
          // eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
          audio.addEventListener('error', rehydrationError);

          // Initialize refs with the recovered position
          currentSongIdRef.current = song.id;
          playbackSnapshotRef.current = { currentTime: rehydratedTime, duration: 0, songId: song.id };
          lastProgressValueRef.current = rehydratedTime;
          hasScrobbledRef.current = false;
          scrobbleThresholdReachedRef.current = false;

          // Load audio directly (skip loadSong which would setCurrentTime(0))
          setIsLoading(true);
          clearCrossfade();

          audio.src = song.url;
          audio.load();
          return;
        }

        // The browser gave up on this song: its file is gone, or the connection broke off.
        const skipUnavailableSong = async (reason: string) => {
          setIsLoading(false);
          // The queue is everybody's: only the device that plays takes a song out of it. A paused one loads
          // what plays elsewhere too, and removed song after song for all of them when it couldn't.
          if (!useAudioStore.getState().isPlaying) {
            notLoadedRef.current = song.id;
            return;
          }
          const why = await whyNotLoaded(song.url);
          const state = useAudioStore.getState();
          const failedSong = state.playlist[state.currentSongIndex];
          if (failedSong?.id !== song.id) return; // another one was picked meanwhile
          if (why === 'signed out' || why === 'no connection' || !state.isPlaying) {
            notLoadedRef.current = song.id;
            if (!state.isPlaying) return;
            console.warn(`[PLAYER] "${song.id}" not loaded: ${why}, pausing`);
            toast.error(why === 'signed out' ? "You're signed out. Sign in to play." : "Can't reach the server. Tap play to try again.",
              why === 'signed out' ? { action: { label: 'Sign in', onClick: () => window.location.assign('/login') } } : undefined);
            setIsPlaying(false);
            return;
          }
          const tried = secondTryRef.current;
          if (why === 'unclear' && (tried.id !== song.id || Date.now() - tried.at > 60_000)) {
            console.warn(`[PLAYER] "${song.id}" not loaded, but the server has it: once more`);
            secondTryRef.current = { id: song.id, at: Date.now() };
            loadAgain(song.id);
            return;
          }
          consecutiveFailuresRef.current++;
          const songName = failedSong?.title || failedSong?.name || 'Unknown';
          const artistName = failedSong?.artist || '';

          if (consecutiveFailuresRef.current > 5) {
            toast.error('Multiple songs unavailable — stopping playback');
            console.error('[PLAYER] Too many consecutive failures, stopping');
            setIsPlaying(false);
            consecutiveFailuresRef.current = 0;
            return;
          }

          toast.warning(`Skipped "${songName}"${artistName ? ` by ${artistName}` : ''} — ${reason}`);
          if (why === 'unclear') {
            // It stays in the queue: only this browser couldn't load it. Not a skip to learn from either.
            useAudioStore.setState({ lastKnownPosition: 0, lastKnownDuration: 0 });
            state.nextSong(true);
          } else if (state.playlist.length > 1) {
            console.warn(`[PLAYER] "${songName}" ${reason}, removing from queue`);
            state.removeFromQueue(state.currentSongIndex);
          }
        };

        // Non-destructive handler for load timeouts.
        // Timeouts usually indicate the library/network is slow, not that the
        // song is missing — keep the song in the queue and pause playback after
        // a few consecutive timeouts so the user can retry without losing it.
        const handleLoadTimeout = () => {
          setIsLoading(false);
          consecutiveTimeoutsRef.current++;
          console.warn(`[PLAYER] Load timeout #${consecutiveTimeoutsRef.current} — keeping song in queue`);

          if (consecutiveTimeoutsRef.current >= 3) {
            toast.error('Library is slow to respond — playback paused. Tap play to retry.');
            console.warn('[PLAYER] Multiple load timeouts, pausing playback');
            setIsPlaying(false);
            consecutiveTimeoutsRef.current = 0;
          } else {
            toast.warning('Song is taking a while to load — library may be slow');
          }
        };

        const startedAt = Date.now();

        const handleCanPlay = () => {
          clearTimeout(loadTimeoutRef.current);
          setIsLoading(false);
          consecutiveFailuresRef.current = 0;
          consecutiveTimeoutsRef.current = 0;
          // Transfer to this device (#584): continue where the other device was. It was asked for as this load
          // started, however long that took.
          const handoffSec = takePendingHandoffSeek(song.id, startedAt);
          if (handoffSec !== null && handoffSec > 0) {
            try {
              audio.currentTime = handoffSec;
              setCurrentTime(handoffSec);
            } catch { /* not seekable yet: start from the top */ }
          }
          if (useAudioStore.getState().isPlaying) {
            ensureGraphInitializedRef.current();
            audio.play().catch((err) => {
              // Cold iOS launch + async start (radio): no gesture, so the
              // play is refused. Pause and ask for a tap rather than leaving
              // the stall watchdog to "recover" a deck it can't start (#311).
              if (isAutoplayBlocked(err)) handleAutoplayBlocked('song loaded', setIsPlaying);
              else console.error(err);
            });
          }
          // Send "now playing" to Navidrome (forwarded to Last.fm)
          if (song.id) {
            scrobbleSong(song.id, false).catch(console.error);
          }
        };

        const handleError = (e: Event) => {
          clearTimeout(loadTimeoutRef.current);
          const errorDeck = e.target as HTMLAudioElement;
          const activeDeck = getActiveDeck();
          if (errorDeck !== activeDeck) return;
          // A deck whose src was cleared (reset/recovery) errors with nothing
          // loaded: that's not the song being unavailable (#311).
          if (!errorDeck.getAttribute('src')) return;
          console.error('Audio load error:', errorDeck?.error);
          void skipUnavailableSong('unavailable');
        };

        canPlayHandlerRef.current = handleCanPlay;
        errorHandlerRef.current = handleError;

        // Listeners are cleaned up via refs in the unmount effect below
        // eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
        audio.addEventListener('canplay', handleCanPlay);
        // eslint-disable-next-line @eslint-react/web-api-no-leaked-event-listener
        audio.addEventListener('error', handleError);
        setIsLoading(true);
        loadSong(song);

        // Safety timeout: skip song if it doesn't load within 10 seconds.
        // Browser native error events can take 30+ seconds; this prevents
        // long silences that cause AudioContext suspension on mobile.
        //
        // Stale-timeout guard: if a crossfade completed in the intervening 10s,
        // completeCrossfade reset this deck's src (readyState → 0) and moved
        // playback to the other deck. Without these guards we'd evict the now-
        // playing song at the store's currentSongIndex based on a stale deck.
        clearTimeout(loadTimeoutRef.current);
        loadTimeoutRef.current = setTimeout(() => {
          if (audio !== getActiveDeck()) {
            console.log(`[PLAYER] Load timeout fired on stale deck (crossfade swapped) — ignoring`);
            return;
          }
          const liveState = useAudioStore.getState();
          if (liveState.playlist[liveState.currentSongIndex]?.id !== song.id) {
            console.log(`[PLAYER] Load timeout fired for superseded song — ignoring`);
            return;
          }
          if (audio.readyState < 2 && isArriving(audio, { songId: song.id })) {
            // Slow, but it is coming (#422): canplay starts it.
            console.log(`[PLAYER] Song still on its way after 10s — waiting for it`);
            setIsLoading(false);
            toast.warning('Song is taking a while to load — the connection is slow');
            return;
          }
          if (audio.readyState < 2) {
            // Its events stay on: the watchdog loads it again, and then it starts, or says why it can't.
            console.warn(`[PLAYER] Song load timeout (10s) — readyState=${audio.readyState}`);
            handleLoadTimeout();
          }
        }, 10000);

        return () => {
          if (scrobbleThresholdReachedRef.current && !hasScrobbledRef.current && currentSongIdRef.current) {
            hasScrobbledRef.current = true;
            scrobbleSong(currentSongIdRef.current, true).catch(console.error);
          }
        };
      }
    }
  }, [enabled, again, currentSongIndex, playlist, loadSong, getActiveDeck, setIsPlaying, setCurrentTime, clearCrossfade, crossfadeInProgressRef, crossfadeJustCompletedRef, deckARef, deckBRef, activeDeckRef, lastProgressTimeRef, lastProgressValueRef, setActiveDeck, currentSongIdRef, playbackSnapshotRef, hasScrobbledRef, scrobbleThresholdReachedRef, canPlayHandlerRef, errorHandlerRef, ensureGraphInitializedRef, consecutiveFailuresRef, setIsLoading]);

}
