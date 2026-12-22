import { useRef, useCallback, useEffect } from 'react';
import { useAudioStore } from '@/lib/stores/audio';
import { hasRealSong } from './useDualDeckAudio';
import { handleAutoplayBlocked, isAutoplayBlocked } from '@/lib/utils/audio-unlock';
import { BufferGrowth, isStillDownloading } from '@/lib/utils/deck-download';

export interface UseStallRecoveryOptions {
  getActiveDeck: () => HTMLAudioElement | null;
  crossfadeInProgressRef: React.RefObject<boolean>;
  onMaxAttemptsReached: () => void;
  resumeContext: () => Promise<boolean>;
  /** false = this engine is off (the iOS native player owns playback). Default true. */
  enabled?: boolean;
}

export interface UseStallRecoveryReturn {
  recoveryAttemptRef: React.RefObject<number>;
  lastProgressTimeRef: React.RefObject<number>;
  lastProgressValueRef: React.RefObject<number>;
  attemptStallRecovery: (audio: HTMLAudioElement, source: string) => Promise<boolean>;
  resetRecoveryState: () => void;
}

/**
 * Handles stall detection and recovery for audio playback.
 *
 * Features:
 * - Uses shared AudioContext resume from useWebAudioGraph
 * - Escalating recovery strategies: play -> seek back -> reload
 * - Stall watchdog interval monitors playback progress
 * - Visibility change stall detection
 */
export function useStallRecovery({
  getActiveDeck,
  crossfadeInProgressRef,
  onMaxAttemptsReached,
  resumeContext,
  enabled = true,
}: UseStallRecoveryOptions): UseStallRecoveryReturn {
  // Recovery state refs
  const recoveryAttemptRef = useRef<number>(0);
  // eslint-disable-next-line react-hooks/purity -- initial timestamp for stall detection, safe in ref
  const lastProgressTimeRef = useRef<number>(Date.now());
  const lastProgressValueRef = useRef<number>(0);
  const stallWatchdogIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Where the current run of recovery attempts stalled. The attempt counter
  // only resets once playback gets past this point (#297): play() resolves on
  // iOS even when no data will ever arrive, and the seek-back strategies replay
  // buffered audio right up to the same edge — so "not paused" or "moved a
  // little" kept recovery looping on the cheap strategies and the reload in
  // attempt 3 (the one that makes Safari refetch) never ran.
  const stalledAtRef = useRef<number>(0);
  // When the deck's buffer last grew (#422): a slow download moves the buffer, not the playhead.
  const bufferGrowthRef = useRef(new BufferGrowth());

  // Reactive so the watchdog effect below re-runs when playback starts. Reading
  // this via getState() (and omitting it from the effect deps) left the watchdog
  // starting only on an incidental remount, not when the user pressed play — the
  // deps fix was collateral damage from the #170 revert, unrelated to the
  // audio-session-stealing frozen-clock probe that revert actually targeted.
  const isPlaying = useAudioStore((s) => s.isPlaying);

  // Helper to play with timeout - iOS play() can hang
  const playWithTimeout = useCallback(async (audio: HTMLAudioElement, timeoutMs: number = 3000): Promise<void> => {
    const playPromise = audio.play();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('play() timeout')), timeoutMs)
    );
    await Promise.race([playPromise, timeoutPromise]);
  }, []);

  const isPastStall = useCallback((audio: HTMLAudioElement): boolean => {
    const STABLE_PAST_STALL_S = 1;
    return audio.currentTime > stalledAtRef.current + STABLE_PAST_STALL_S;
  }, []);

  // Centralized stall recovery with escalating strategies
  const attemptStallRecovery = useCallback(async (audio: HTMLAudioElement, source: string): Promise<boolean> => {
    const MAX_RECOVERY_ATTEMPTS = 3;
    const attempt = ++recoveryAttemptRef.current;
    // Use lastProgressValueRef as fallback - audio.currentTime might already be 0 if browser reclaimed resources
    const savedTime = audio.currentTime > 0
      ? audio.currentTime
      : lastProgressValueRef.current;
    stalledAtRef.current = attempt === 1 ? savedTime : Math.max(stalledAtRef.current, savedTime);

    console.log(`🔧 [RECOVERY] Attempt ${attempt}/${MAX_RECOVERY_ATTEMPTS} from ${source} at ${savedTime.toFixed(1)}s (audio=${audio.currentTime.toFixed(1)}s, saved=${lastProgressValueRef.current.toFixed(1)}s)`);

    // Max attempts reached - skip to next song
    if (attempt > MAX_RECOVERY_ATTEMPTS) {
      console.log('🔧 [RECOVERY] Max attempts reached - skipping to next song');
      recoveryAttemptRef.current = 0;
      onMaxAttemptsReached();

      // Try to play the next song
      setTimeout(() => {
        const deck = getActiveDeck();
        if (deck) {
          deck.play().catch(err => console.error('🔧 [RECOVERY] Next song play failed:', err));
        }
      }, 500);

      return false;
    }

    // Always check AudioContext first (uses shared context from useWebAudioGraph)
    await resumeContext();

    try {
      if (attempt === 1) {
        // Attempt 1: Simple play() to kick the browser into continuing to buffer
        console.log('🔧 [RECOVERY] Strategy 1: play() to kick buffering');
        await playWithTimeout(audio);
        console.log('🔧 [RECOVERY] Attempt 1 succeeded');
      } else if (attempt === 2) {
        // Attempt 2: Seek back a few seconds and play
        const seekTarget = Math.max(0, savedTime - 3);
        console.log(`🔧 [RECOVERY] Strategy 2: seek back to ${seekTarget.toFixed(1)}s`);

        audio.currentTime = seekTarget;
        await playWithTimeout(audio);
        console.log('🔧 [RECOVERY] Attempt 2 succeeded');
      } else if (isStillDownloading(audio) && bufferGrowthRef.current.grewRecently(audio, Date.now())) {
        // Attempt 3 on a deck that's still downloading (#422): a reload would throw away what has
        // arrived and fetch it again from the start, so on a slow link the song would never play.
        console.log('🔧 [RECOVERY] Strategy 3 skipped: still downloading, buffer growing - play() instead of reload');
        await playWithTimeout(audio);
        console.log('🔧 [RECOVERY] Attempt 3 succeeded');
      } else {
        // Attempt 3: Full reload - load() re-fetches the current src, seek, play.
        // Don't clear src first: `src = ''` fires an error event, and the song
        // loader's error handler reads that as "song unavailable" and removes a
        // healthy song from the queue (#311).
        const seekTarget = Math.max(0, savedTime - 5);
        console.log(`🔧 [RECOVERY] Strategy 3: full reload, seek to ${seekTarget.toFixed(1)}s`);

        audio.pause();
        audio.load();

        // Wait for enough data to seek
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Reload timeout')), 10000);
          const onCanPlay = () => {
            clearTimeout(timeout);
            audio.removeEventListener('canplay', onCanPlay);
            resolve();
          };
          audio.addEventListener('canplay', onCanPlay);
        });

        audio.currentTime = seekTarget;
        await playWithTimeout(audio, 5000); // Longer timeout for reload
        console.log('🔧 [RECOVERY] Attempt 3 succeeded');
      }

      // play() resolving isn't recovery — only progress past the stall is. The
      // watchdog checks this every tick while visible; this covers a hidden page.
      setTimeout(() => {
        if (recoveryAttemptRef.current === 0 || getActiveDeck() !== audio || audio.paused) return;
        if (isPastStall(audio)) {
          recoveryAttemptRef.current = 0;
          console.log('🔧 [RECOVERY] Playback stable - reset recovery counter');
        } else {
          console.log(`🔧 [RECOVERY] Still at ${audio.currentTime.toFixed(1)}s, not past the stall at ${stalledAtRef.current.toFixed(1)}s - next stall escalates`);
        }
      }, 5000);

      // Update progress tracking refs to prevent immediate re-trigger
      lastProgressTimeRef.current = Date.now();
      lastProgressValueRef.current = audio.currentTime;

      return true;
    } catch (err) {
      if (isAutoplayBlocked(err)) {
        // Not a stall: iOS won't allow play() until the user taps. Retrying
        // can't succeed, so don't spend attempts (or escalate to a reload).
        recoveryAttemptRef.current = 0;
        handleAutoplayBlocked(`recovery attempt ${attempt}`, useAudioStore.getState().setIsPlaying);
        return false;
      }
      console.log(`🔧 [RECOVERY] Attempt ${attempt} failed:`, (err as Error).message);
      return false;
    }
  }, [resumeContext, getActiveDeck, onMaxAttemptsReached, playWithTimeout, isPastStall]);

  // Reset recovery state (called when song changes)
  const resetRecoveryState = useCallback(() => {
    recoveryAttemptRef.current = 0;
    stalledAtRef.current = 0;
    lastProgressValueRef.current = 0;
    lastProgressTimeRef.current = Date.now();
  }, []);

  // Stall watchdog effect - monitors playback progress
  useEffect(() => {
    if (!enabled) return;
    const STALL_THRESHOLD_MS = 5000; // 5 seconds no progress = stall
    const CHECK_INTERVAL_MS = 2000;  // Check every 2 seconds
    const MIN_PROGRESS_DELTA = 0.5;  // Minimum progress to consider "advancing"

    // Clear any existing interval
    if (stallWatchdogIntervalRef.current) {
      clearInterval(stallWatchdogIntervalRef.current);
      stallWatchdogIntervalRef.current = null;
    }

    // Only run watchdog when we should be playing
    if (!isPlaying) {
      return;
    }

    console.log('🐕 [WATCHDOG] Starting stall watchdog');

    stallWatchdogIntervalRef.current = setInterval(() => {
      const audio = getActiveDeck();
      if (!audio) return;

      // Skip during crossfade
      if (crossfadeInProgressRef.current) return;

      // Skip when page is hidden
      if (document.visibilityState === 'hidden') return;

      const storeIsPlaying = useAudioStore.getState().isPlaying;

      // DESYNC DETECTION: store says playing but audio is paused
      if (audio.paused) {
        if (audio.duration > 0 && audio.currentTime >= audio.duration - 0.5) return;

        if (storeIsPlaying && hasRealSong(audio)) {
          if (audio.readyState >= 2) {
            const savedPosition = lastProgressValueRef.current;
            console.log(`🚨 [WATCHDOG] Desync: store=playing, audio=paused at ${audio.currentTime.toFixed(1)}s (was ${savedPosition.toFixed(1)}s)`);

            if (audio.currentTime < 1 && savedPosition > 1) {
              audio.currentTime = savedPosition;
            }

            audio.play().catch(err => {
              console.error(`🚨 [WATCHDOG] Desync recovery failed: ${err.message}`);
              attemptStallRecovery(audio, 'watchdog-desync');
            });
          }
        }
        return;
      }

      // Skip if store says we shouldn't be playing
      if (!storeIsPlaying) return;

      // Skip if no real audio loaded
      if (!hasRealSong(audio)) return;

      if (recoveryAttemptRef.current > 0 && isPastStall(audio)) {
        recoveryAttemptRef.current = 0;
        console.log(`🔧 [RECOVERY] Played past the stall at ${stalledAtRef.current.toFixed(1)}s - reset recovery counter`);
      }

      const now = Date.now();
      const currentProgress = audio.currentTime;

      // Check if time has advanced meaningfully
      if (currentProgress > lastProgressValueRef.current + MIN_PROGRESS_DELTA) {
        lastProgressTimeRef.current = now;
        lastProgressValueRef.current = currentProgress;
        return;
      }

      // The playhead isn't moving, but the download is (#422): a slow link, not a stall.
      if (bufferGrowthRef.current.update(audio, now) && isStillDownloading(audio)) {
        lastProgressTimeRef.current = now;
        return;
      }

      // No progress - check if we've exceeded the stall threshold
      const timeSinceProgress = now - lastProgressTimeRef.current;

      if (timeSinceProgress > STALL_THRESHOLD_MS) {
        console.log(`🚨 [WATCHDOG] Stall detected! No progress for ${(timeSinceProgress / 1000).toFixed(1)}s at ${currentProgress.toFixed(1)}s`);

        const bufferedEnd = audio.buffered.length > 0
          ? audio.buffered.end(audio.buffered.length - 1)
          : 0;
        console.log(`🚨 [WATCHDOG] Buffer state: currentTime=${currentProgress.toFixed(1)}, buffered=${bufferedEnd.toFixed(1)}, readyState=${audio.readyState}`);

        attemptStallRecovery(audio, 'watchdog');
        lastProgressTimeRef.current = now;
      }
    }, CHECK_INTERVAL_MS);

    return () => {
      if (stallWatchdogIntervalRef.current) {
        clearInterval(stallWatchdogIntervalRef.current);
        stallWatchdogIntervalRef.current = null;
        console.log('🐕 [WATCHDOG] Stopped stall watchdog');
      }
    };
  }, [enabled, isPlaying, getActiveDeck, crossfadeInProgressRef, attemptStallRecovery, isPastStall]);

  return {
    recoveryAttemptRef,
    lastProgressTimeRef,
    lastProgressValueRef,
    attemptStallRecovery,
    resetRecoveryState,
  };
}
