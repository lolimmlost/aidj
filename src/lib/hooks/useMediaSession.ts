import { useRef, useEffect, useCallback } from 'react';
import { useAudioStore } from '@/lib/stores/audio';
import { Song, hasRealSong } from './useDualDeckAudio';
import { isReleasedCopy } from '@/lib/services/replaced-copy';
import { useSpeakerOutput } from '@/lib/stores/speaker-output';
import { externalAudioOwner } from '@/lib/utils/audio-owner';

/**
 * Another app took the audio (a YouTube short, a video, a call): iOS pauses our deck while we're in
 * the background, and nothing of ours asked for it. Honor that: mark the pause as the person's, so
 * coming back to the app doesn't restart the song over the other app.
 *
 * - 'honor': still paused after OTHER_APP_CHECK_MS, the store still says playing, page still hidden.
 * - 'wait': a Web Audio interruption is still settling (#176: those recover on their own); look again
 *   once INTERRUPT_SETTLE_MS has passed since it.
 * - 'ignore': anything else (we paused it, the song ended or failed, it's loading, it already resumed).
 */
export const OTHER_APP_CHECK_MS = 1500;
export const INTERRUPT_SETTLE_MS = 5000;
export interface OtherAppPauseState {
  hidden: boolean;
  deckPaused: boolean;
  deckEnded: boolean;
  deckFailed: boolean;
  deckReadyState: number;
  deckTime: number;
  storePlaying: boolean;
  /** crossfade, house speaker, the Lab, a released copy: something of ours owns the pause */
  ourPause: boolean;
  lastInterruptAt: number;
  now: number;
}
export function otherAppPauseVerdict(s: OtherAppPauseState): 'honor' | 'wait' | 'ignore' {
  if (!s.hidden || !s.deckPaused || !s.storePlaying || s.ourPause) return 'ignore';
  if (s.deckEnded || s.deckFailed || s.deckReadyState < 2 || s.deckTime <= 0) return 'ignore';
  if (s.lastInterruptAt > 0 && s.now - s.lastInterruptAt < INTERRUPT_SETTLE_MS) return 'wait';
  return 'honor';
}

/**
 * A lock-screen play that comes straight back after a pause, while the app is in the background
 * (#445). With another copy of the app holding the lock screen, iOS answered every pause with a play
 * 0.4 s later; nobody taps pause and then play that fast on a locked phone.
 */
export const BOUNCE_MS = 1500;
export function isBouncedPlay(lastPauseAt: number, now: number, hidden: boolean): boolean {
  return hidden && lastPauseAt > 0 && now - lastPauseAt < BOUNCE_MS;
}

/**
 * A pause inside the glitch window still counts when it's the second one asked for within a few
 * seconds (#445). The OS glitch (#176) sends one stray pause; someone pressing pause again means it.
 * A play in between does NOT reset this: on a real iPhone, pause → play → pause within a few seconds
 * is ordinary use, and resetting on the play swallowed both later pauses (tried and reverted 2026-12-06).
 */
export const REPEAT_PAUSE_MS = 8000;
export function isRepeatPause(previousPauseRequestAt: number, now: number): boolean {
  return previousPauseRequestAt > 0 && now - previousPauseRequestAt < REPEAT_PAUSE_MS;
}

export interface UseMediaSessionOptions {
  currentSong: Song | null;
  getActiveDeck: () => HTMLAudioElement | null;
  deckARef: React.RefObject<HTMLAudioElement | null>;
  deckBRef: React.RefObject<HTMLAudioElement | null>;
  activeDeckRef: React.MutableRefObject<'A' | 'B'>;
  crossfadeInProgressRef: React.MutableRefObject<boolean>;
  setGainImmediate?: (deck: 'A' | 'B', value: number) => void;
  resumeContext?: () => Promise<boolean>;
  onPreviousTrack: () => void;
  onNextTrack: () => void;
  /** false = this engine is off (the iOS native player owns playback). Default true. */
  enabled?: boolean;
}

/**
 * Manages iOS lock screen / notification controls via Media Session API.
 *
 * Key requirements for iOS:
 * 1. Set action handlers INSIDE the 'playing' event, NOT on component mount
 * 2. Do NOT set seekbackward/seekforward - iOS shows seek OR track buttons, not both
 * 3. Update position state periodically via setPositionState()
 * 4. Set metadata with artwork for lock screen display
 *
 * Features:
 * - Debounce mechanism for Bluetooth disconnect/reconnect rapid events
 * - Registers handlers on BOTH decks for crossfade support
 * - Guards against inactive deck events during crossfade
 */
export function useMediaSession({
  currentSong,
  getActiveDeck,
  deckARef,
  deckBRef,
  activeDeckRef,
  crossfadeInProgressRef,
  setGainImmediate,
  resumeContext,
  onPreviousTrack,
  onNextTrack,
  enabled = true,
}: UseMediaSessionOptions): void {
  // Debounce state refs (survive remounts during Bluetooth changes)
  const mediaSessionDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mediaSessionPendingActionRef = useRef<'play' | 'pause' | null>(null);
  const mediaSessionLastExecutedRef = useRef<{ action: 'play' | 'pause'; time: number } | null>(null);
  // when the lock screen last asked for pause, and the time before that (for isRepeatPause)
  const pauseRequestsRef = useRef<{ last: number; previous: number }>({ last: 0, previous: 0 });
  // pending otherAppPauseVerdict check after the deck paused in the background
  const otherAppCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { setIsPlaying, markUserPause } = useAudioStore();

  // Debounce mechanism for Bluetooth disconnect/reconnect rapid events
  const DEBOUNCE_MS = 300;
  const COOLDOWN_MS = 500;
  // An OS audio interruption (call, app-switch, Bluetooth blip) emits a spurious
  // play→pause pair via Media Session; the pause lands ~2s after the play, right at
  // the old 2000ms edge, so it slipped through and was cemented as a user pause —
  // killing an otherwise-recoverable session (#176). Widened to give margin over
  // that ~2s bounce while staying below any plausible real play-then-pause gesture.
  const GLITCH_WINDOW_MS = 3500;

  const executeMediaAction = useCallback((action: 'play' | 'pause') => {
    const activeDeck = getActiveDeck();
    if (!activeDeck) return;
    if (isReleasedCopy()) return;

    // A play bounced straight back after a pause while in the background: keep the pause (#445)
    if (action === 'play') {
      const lastExec = mediaSessionLastExecutedRef.current;
      const lastPauseAt = Math.max(lastExec?.action === 'pause' ? lastExec.time : 0, useAudioStore.getState()._userPauseAt || 0);
      if (isBouncedPlay(lastPauseAt, Date.now(), document.visibilityState === 'hidden')) {
        console.log(`🎛️ Media Session: ignoring play - came straight back ${Date.now() - lastPauseAt}ms after a pause`);
        if (!activeDeck.paused) activeDeck.pause();
        return;
      }
    }

    // Cooldown check: prevent rapid toggling
    const lastExec = mediaSessionLastExecutedRef.current;
    if (lastExec && lastExec.action !== action) {
      const timeSinceLastExec = Date.now() - lastExec.time;
      if (timeSinceLastExec < COOLDOWN_MS) {
        console.log(`🎛️ Media Session: cooldown active (${timeSinceLastExec}ms since ${lastExec.action})`);
        const audioIsPlaying = !activeDeck.paused;
        if ((action === 'play' && audioIsPlaying) || (action === 'pause' && !audioIsPlaying)) {
          console.log(`🎛️ Media Session: audio already ${audioIsPlaying ? 'playing' : 'paused'} - syncing store only`);
          setIsPlaying(audioIsPlaying);
          mediaSessionLastExecutedRef.current = { action, time: Date.now() };
          return;
        }
      }
    }

    // Reality check: only block spurious pause events during rapid toggling
    const storeIsPlaying = useAudioStore.getState().isPlaying;
    const audioIsPlaying = !activeDeck.paused;
    const lastExecTime = mediaSessionLastExecutedRef.current?.time || 0;
    const timeSinceLastAction = Date.now() - lastExecTime;

    if (action === 'pause' && audioIsPlaying && storeIsPlaying) {
      if (timeSinceLastAction < GLITCH_WINDOW_MS && lastExecTime > 0) {
        if (!isRepeatPause(pauseRequestsRef.current.previous, Date.now())) {
          console.log(`🎛️ Media Session: ignoring pause - within glitch window`);
          return;
        }
        console.log(`🎛️ Media Session: accepting pause - second pause within ${REPEAT_PAUSE_MS / 1000}s`);
      }

      console.log(`🎛️ Media Session: accepting pause - user-initiated`);
    }

    if (action === 'play') {
      console.log('🎛️ Media Session: executing play');
      activeDeck.play().catch(err => {
        console.error('🎛️ Media Session play failed:', err);
      });
      setIsPlaying(true);
    } else {
      console.log('🎛️ Media Session: executing pause');
      activeDeck.pause();
      markUserPause();
      setIsPlaying(false);
    }

    mediaSessionLastExecutedRef.current = { action, time: Date.now() };
  }, [getActiveDeck, setIsPlaying, markUserPause]);

  const debouncedMediaAction = useCallback((action: 'play' | 'pause') => {
    if (mediaSessionPendingActionRef.current === action) {
      console.log(`🎛️ Media Session: ignoring duplicate ${action}`);
      return;
    }

    mediaSessionPendingActionRef.current = action;

    if (mediaSessionDebounceRef.current) {
      clearTimeout(mediaSessionDebounceRef.current);
    }

    mediaSessionDebounceRef.current = setTimeout(() => {
      if (mediaSessionPendingActionRef.current) {
        executeMediaAction(mediaSessionPendingActionRef.current);
        mediaSessionPendingActionRef.current = null;
      }
      mediaSessionDebounceRef.current = null;
    }, DEBOUNCE_MS);
  }, [executeMediaAction]);

  // Media Session effect
  useEffect(() => {
    if (!enabled) return;
    if (!('mediaSession' in navigator)) return;
    // a copy that let go for a newer one keeps the lock screen clear (#445)
    if (isReleasedCopy()) return;

    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    if (!deckA || !deckB || !currentSong) return;

    // Helper: get a usable duration value. iOS streaming via range requests
    // often reports audio.duration as Infinity. Fall back to the store's
    // duration (set from the song metadata or a previous valid read).
    const getUsableDuration = (deck: HTMLAudioElement): number => {
      if (deck.duration && isFinite(deck.duration) && deck.duration > 0) {
        return deck.duration;
      }
      const storeDuration = useAudioStore.getState().duration;
      if (storeDuration && isFinite(storeDuration) && storeDuration > 0) {
        return storeDuration;
      }
      return 0;
    };

    const setupMediaSession = () => {
      // Read current song from store to avoid stale closure during rapid skips.
      // The effect re-runs on currentSong change, but rapid next presses can
      // fire 'playing' events before the effect re-runs with the new song.
      const storeState = useAudioStore.getState();
      const liveSong = storeState.playlist[storeState.currentSongIndex] || currentSong;
      const song = liveSong as Song & { albumId?: string; album?: string };

      // Build artwork array for lock screen display
      const artwork: MediaImage[] = [];
      if (song.albumId) {
        const coverUrl = `/api/navidrome/rest/getCoverArt?id=${song.albumId}&size=512`;
        artwork.push(
          { src: coverUrl, sizes: '512x512', type: 'image/jpeg' },
          { src: coverUrl.replace('size=512', 'size=256'), sizes: '256x256', type: 'image/jpeg' },
        );
      }

      navigator.mediaSession.metadata = new MediaMetadata({
        title: song.name || song.title || 'Unknown Song',
        artist: song.artist || 'Unknown Artist',
        album: song.album || '',
        artwork: artwork.length > 0 ? artwork : undefined,
      });

      // Update position state from active deck
      const activeDeck = getActiveDeck();
      if (activeDeck) {
        const duration = getUsableDuration(activeDeck);
        if (duration > 0 && isFinite(activeDeck.currentTime)) {
          try {
            navigator.mediaSession.setPositionState({
              duration,
              playbackRate: activeDeck.playbackRate,
              position: Math.min(activeDeck.currentTime, duration),
            });
          } catch {
            // Position state not supported
          }
        }
      }
    };

    // Lock-screen / headphone / car controls. Registered when playback starts (the iOS fix above) and
    // also while paused (#445): with no handlers, iOS answers a remote play by starting every <audio>
    // element itself, the empty standby deck included, and the app only finds out afterwards.
    const registerHandlers = () => {
      try {
        navigator.mediaSession.setActionHandler('play', () => {
          console.log('🎛️ Media Session: play requested');
          // Resume AudioContext — this handler runs with user gesture context
          // from the lock screen, so iOS will allow ctx.resume() here.
          resumeContext?.();
          debouncedMediaAction('play');
        });

        navigator.mediaSession.setActionHandler('pause', () => {
          console.log('🎛️ Media Session: pause requested');
          // one tap can arrive twice within the debounce: only a later, separate press is a repeat
          const now = Date.now();
          const { last } = pauseRequestsRef.current;
          if (now - last > DEBOUNCE_MS) pauseRequestsRef.current = { previous: last, last: now };
          debouncedMediaAction('pause');
        });

        navigator.mediaSession.setActionHandler('previoustrack', () => {
          console.log('🎛️ Media Session: previoustrack');
          resumeContext?.();
          onPreviousTrack();
          setTimeout(() => {
            const activeDeck = getActiveDeck();
            if (activeDeck) activeDeck.play().catch(console.error);
          }, 100);
        });

        navigator.mediaSession.setActionHandler('nexttrack', () => {
          console.log('🎛️ Media Session: nexttrack');
          resumeContext?.();
          onNextTrack();
          setTimeout(() => {
            const activeDeck = getActiveDeck();
            if (activeDeck) activeDeck.play().catch(console.error);
          }, 100);
        });

        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (details.seekTime !== undefined && isFinite(details.seekTime)) {
            console.log('🎛️ Media Session: seekto', details.seekTime);
            const activeDeck = getActiveDeck();
            if (activeDeck) activeDeck.currentTime = details.seekTime;
          }
        });

        console.log('🎛️ Media Session handlers registered');
      } catch (e) {
        console.error('🎛️ Failed to set media session handlers:', e);
      }
    };

    // iOS FIX: Set action handlers inside 'playing' event
    const handlePlaying = (event?: Event) => {
      const playingDeck = event?.target as HTMLAudioElement | undefined ?? getActiveDeck();
      if (!playingDeck) return;

      const isActiveDeck = playingDeck === (activeDeckRef.current === 'A' ? deckA : deckB);

      // Only set up Media Session for the ACTIVE deck
      if (!isActiveDeck && !crossfadeInProgressRef.current) {
        console.log(`🎛️ Media Session: Ignoring playing event from inactive deck - muting via GainNode`);
        // Mute via GainNode instead of element.volume (which is locked at 1.0)
        const inactiveDeckLabel = activeDeckRef.current === 'A' ? 'B' : 'A';
        setGainImmediate?.(inactiveDeckLabel, 0);
        if (navigator.mediaSession) {
          navigator.mediaSession.playbackState = 'playing';
        }
        return;
      }

      if (!isActiveDeck && crossfadeInProgressRef.current) {
        console.log(`🎛️ Media Session: Inactive deck playing during crossfade`);
        return;
      }

      console.log('🎛️ Media Session: Setting up handlers');
      setupMediaSession();
      navigator.mediaSession.playbackState = 'playing';

      // Sync store state when audio starts playing — but not right after a
      // pause. A store-only pause (remote command, takeover) changes the remote-
      // aware callbacks, re-running this effect before the element has paused;
      // syncing here would flip the store back to playing (#256).
      const { isPlaying: storePlaying, _userPauseAt: userPauseAt } = useAudioStore.getState();
      const isRecentUserPause = userPauseAt > 0 && Date.now() - userPauseAt < 3000;
      if (!storePlaying && !isRecentUserPause) {
        console.log('🎛️ Media Session: Syncing store isPlaying=true');
        setIsPlaying(true);
      }

      registerHandlers();
    };

    const checkOtherAppTookAudio = (deck: HTMLAudioElement, delayMs: number) => {
      if (otherAppCheckRef.current) clearTimeout(otherAppCheckRef.current);
      otherAppCheckRef.current = setTimeout(() => {
        otherAppCheckRef.current = null;
        const store = useAudioStore.getState();
        const speaker = useSpeakerOutput.getState();
        const now = Date.now();
        const verdict = otherAppPauseVerdict({
          hidden: document.visibilityState === 'hidden',
          deckPaused: deck.paused,
          deckEnded: deck.ended,
          deckFailed: !!deck.error || !hasRealSong(deck),
          deckReadyState: deck.readyState,
          deckTime: deck.currentTime,
          storePlaying: store.isPlaying,
          ourPause: deck !== getActiveDeck() || crossfadeInProgressRef.current || !!speaker.active || speaker.connecting
            || !!externalAudioOwner() || isReleasedCopy(),
          lastInterruptAt: store._lastAudioContextInterrupt,
          now,
        });
        if (verdict === 'wait') {
          checkOtherAppTookAudio(deck, INTERRUPT_SETTLE_MS - (now - store._lastAudioContextInterrupt));
          return;
        }
        if (verdict !== 'honor') return;
        console.log(`🎛️ Media Session: another app took the audio at ${deck.currentTime.toFixed(1)}s — staying paused`);
        markUserPause(); // first, so the store's pause handling doesn't auto-resume
        setIsPlaying(false);
        navigator.mediaSession.playbackState = 'paused';
      }, Math.max(0, delayMs));
    };

    const handlePause = (event: Event) => {
      if (crossfadeInProgressRef.current) return;
      const pausedDeck = event.target as HTMLAudioElement;
      const currentActive = getActiveDeck();
      if (pausedDeck !== currentActive) return;
      if (document.visibilityState === 'hidden') checkOtherAppTookAudio(pausedDeck, OTHER_APP_CHECK_MS);
      // iOS fires a spurious pause event on visibility change even though
      // audio keeps playing. Delay slightly and re-check before telling
      // the lock screen we're paused, otherwise the controls show "paused"
      // and the duration/scrubber disappears.
      setTimeout(() => {
        const deck = getActiveDeck();
        if (deck && !deck.paused) {
          // Audio is actually still playing — don't mark as paused
          navigator.mediaSession.playbackState = 'playing';
          return;
        }
        navigator.mediaSession.playbackState = 'paused';
      }, 100);
    };

    const handleTimeUpdate = () => {
      const activeDeck = getActiveDeck();
      if (!activeDeck || !isFinite(activeDeck.currentTime)) return;
      const duration = getUsableDuration(activeDeck);
      if (duration > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration,
            playbackRate: activeDeck.playbackRate,
            position: Math.min(activeDeck.currentTime, duration),
          });
        } catch {
          // Ignore
        }
      }
    };

    const handleLoadedMetadata = (event: Event) => {
      const deck = event.target as HTMLAudioElement;
      const currentActive = getActiveDeck();
      if (deck !== currentActive) return;
      setupMediaSession();
    };

    // Re-push position state and playback status on visibility return.
    // iOS stops firing timeupdate while backgrounded, so the lock screen
    // scrubber/duration goes stale. On return, force an update.
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const deck = getActiveDeck();
      if (!deck) return;

      // Re-push position state so lock screen scrubber catches up
      const duration = getUsableDuration(deck);
      if (duration > 0 && isFinite(deck.currentTime)) {
        try {
          navigator.mediaSession.setPositionState({
            duration,
            playbackRate: deck.playbackRate,
            position: Math.min(deck.currentTime, duration),
          });
        } catch {
          // Ignore
        }
      }

      // Correct playback state in case iOS set it to paused spuriously
      if (!deck.paused) {
        navigator.mediaSession.playbackState = 'playing';
      }
    };

    // Register handlers on BOTH decks
    [deckA, deckB].forEach(deck => {
      deck.addEventListener('playing', handlePlaying);
      deck.addEventListener('pause', handlePause);
      deck.addEventListener('loadedmetadata', handleLoadedMetadata);
      deck.addEventListener('timeupdate', handleTimeUpdate);
    });

    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Initial setup if active deck is already playing
    const activeDeck = getActiveDeck();
    if (activeDeck && !activeDeck.paused) {
      handlePlaying();
    } else {
      setupMediaSession();
      registerHandlers();
    }

    return () => {
      if (mediaSessionDebounceRef.current) {
        clearTimeout(mediaSessionDebounceRef.current);
        mediaSessionDebounceRef.current = null;
      }
      mediaSessionPendingActionRef.current = null;

      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (otherAppCheckRef.current) {
        clearTimeout(otherAppCheckRef.current);
        otherAppCheckRef.current = null;
      }

      [deckA, deckB].forEach(deck => {
        deck.removeEventListener('playing', handlePlaying);
        deck.removeEventListener('pause', handlePause);
        deck.removeEventListener('loadedmetadata', handleLoadedMetadata);
        deck.removeEventListener('timeupdate', handleTimeUpdate);
      });

      try {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('previoustrack', null);
        navigator.mediaSession.setActionHandler('nexttrack', null);
        navigator.mediaSession.setActionHandler('seekto', null);
      } catch {
        // Ignore cleanup errors
      }
    };
  }, [enabled, currentSong, setIsPlaying, markUserPause, onPreviousTrack, onNextTrack, getActiveDeck, debouncedMediaAction, deckARef, deckBRef, activeDeckRef, crossfadeInProgressRef, setGainImmediate, resumeContext]);
}
