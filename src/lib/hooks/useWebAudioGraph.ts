import { useRef, useCallback, useState, useEffect } from 'react';
import { useAudioStore } from '@/lib/stores/audio';
import { externalAudioOwner } from '@/lib/utils/audio-owner';
import { isArriving } from '@/lib/utils/deck-download';

export interface WebAudioGraph {
  audioContextRef: React.RefObject<AudioContext | null>;
  gainARef: React.RefObject<GainNode | null>;
  gainBRef: React.RefObject<GainNode | null>;
  analyserRef: React.RefObject<AnalyserNode | null>;
  isInitialized: boolean;
  initializeGraph: (deckA: HTMLAudioElement, deckB: HTMLAudioElement) => boolean;
  scheduleGainRamp: (deck: 'A' | 'B', target: number, durationSec: number, curve?: 'linear' | 'equalpower') => void;
  cancelGainRamp: (deck: 'A' | 'B') => void;
  setGainImmediate: (deck: 'A' | 'B', value: number) => void;
  getGainValue: (deck: 'A' | 'B') => number;
  setMasterVolume: (volume: number) => void;
  resumeContext: () => Promise<boolean>;
  /** On a user play tap: bounce a 'running' context whose output may be dead (#451). */
  kickOutput: () => void;
}

// --- Helpers (pure, no hooks) ---

/**
 * Whether we're inside a user gesture right now. Unknown (no
 * navigator.userActivation, iOS before 16.4) counts as yes, which keeps the
 * behaviour those browsers had.
 */
export function hasTransientUserActivation(): boolean {
  if (typeof navigator === 'undefined') return true;
  const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
  return ua ? ua.isActive : true;
}

import { hasRealSong } from './useDualDeckAudio';

/** Nothing of the song is there yet, but it is coming (#422): no sound to repair, and a reload would start it over. */
const nothingYet = (deck: HTMLAudioElement) => deck.readyState === 0 && isArriving(deck);

/** Compute an equal-power (sin²/cos²) curve value at position t ∈ [0,1]. */
function equalPowerValue(start: number, end: number, t: number): number {
  if (end > start) {
    // Fade in: sin²(t·π/2)
    return start + (end - start) * Math.pow(Math.sin(t * Math.PI / 2), 2);
  }
  // Fade out: 1 − cos²(t·π/2)
  return start + (end - start) * (1 - Math.pow(Math.cos(t * Math.PI / 2), 2));
}

/**
 * Manages a single shared AudioContext and the Web Audio graph for dual-deck crossfade.
 *
 * Audio graph:
 *   <audio A> → SourceA → GainA ──┬──→ masterGain → destination
 *                                  ├──→ AnalyserNode (pre-master)
 *   <audio B> → SourceB → GainB ──┘
 *
 * - GainA/GainB: crossfade ramps (0–1), scheduled on the audio thread
 * - masterGain: user volume slider (immediate value changes)
 * - AnalyserNode: tapped pre-master so visualization is unaffected by volume
 */
/** How long the player can sit paused before the keep-alive stops (#444): covers iOS's brief
 *  false pauses and a quick pause/play, not a stopped player left in the background. */
export const KEEP_ALIVE_GRACE_MS = 60_000;

export function useWebAudioGraph(): WebAudioGraph {
  const audioContextRef = useRef<AudioContext | null>(null);
  const gainARef = useRef<GainNode | null>(null);
  const gainBRef = useRef<GainNode | null>(null);
  const masterGainRef = useRef<GainNode | null>(null);
  /** Whether masterGain → destination is wired right now. The interrupt
   *  handler cuts it; every reconnect sets it back. Tracked because gain
   *  alone can't tell a cut graph from a playing one. */
  const masterConnectedRef = useRef(false);
  /** Set when the page comes back from hidden: another app may have taken the
   *  iOS audio session meanwhile without any statechange, leaving a 'running'
   *  context with dead output (#451). Cleared by any real interrupt cycle. */
  const outputSuspectRef = useRef(false);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const [isInitialized, setIsInitialized] = useState(false);

  // Deck element refs — stored during initializeGraph for iOS recovery
  const deckAElementRef = useRef<HTMLAudioElement | null>(null);
  const deckBElementRef = useRef<HTMLAudioElement | null>(null);

  // iOS interrupt recovery state.
  // wasPlaying captures playback intent before usePlaybackStateSync corrupts
  // the store's isPlaying to false (iOS force-pauses the element).
  // interruptedAt distinguishes quick state bounces (<500ms) from real suspensions.
  // clearWasPlayingTimerRef delays clearing wasPlaying so rapid interrupt cycles
  // don't lose the "was playing" signal.
  const wasPlayingBeforeInterruptRef = useRef<boolean>(false);
  const interruptedAtRef = useRef<number>(0);
  const clearWasPlayingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resumeIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Last observed AudioContext.sampleRate. iOS LPM can renegotiate the rate
  // (48k↔44.1k) across an interrupt/resume cycle, which produces a pitch-shift
  // artifact even after a hard resync. We log the rate at every state
  // transition and explicitly warn if it changes.
  const lastSampleRateRef = useRef<number | null>(null);

  /** Check if the user intentionally paused within the last `windowMs`. */
  const recentlyUserPaused = (windowMs = 8000) => {
    const t = useAudioStore.getState()._userPauseAt;
    return t > 0 && Date.now() - t < windowMs && !useAudioStore.getState().isPlaying;
  };

  /** The silent keep-alive oscillator, while it runs (#444). */
  const keepAliveRef = useRef<{ osc: OscillatorNode; gain: GainNode } | null>(null);
  const keepAliveStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Start the silent keep-alive oscillator if it isn't running. It keeps iOS from suspending the
   * context in the background mid-playback (createMediaElementSource goes silent without it), and
   * runs only while the player plays: a running one also keeps a paused, hidden page alive (#444).
   */
  const startKeepAlive = useCallback((ctx: AudioContext) => {
    if (keepAliveRef.current) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      keepAliveRef.current = { osc, gain };
      console.log('[WEB AUDIO] Silent keep-alive oscillator started');
    } catch (e) {
      console.warn('[WEB AUDIO] Failed to create keep-alive oscillator:', e);
    }
  }, []);

  const stopKeepAlive = useCallback(() => {
    const ka = keepAliveRef.current;
    if (!ka) return;
    keepAliveRef.current = null;
    try { ka.osc.stop(); } catch { /* not started */ }
    try { ka.osc.disconnect(); ka.gain.disconnect(); } catch { /* already disconnected */ }
    console.log('[WEB AUDIO] Silent keep-alive oscillator stopped (not playing)');
  }, []);

  const getGainNode = useCallback((deck: 'A' | 'B'): GainNode | null => {
    return deck === 'A' ? gainARef.current : gainBRef.current;
  }, []);

  // --- Graph initialization ---

  const initializeGraph = useCallback((deckA: HTMLAudioElement, deckB: HTMLAudioElement): boolean => {
    if (isInitialized || audioContextRef.current) return false;

    try {
      const AudioContextClass = window.AudioContext ||
        (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) {
        console.warn('[WEB AUDIO] AudioContext not available');
        return false;
      }

      const ctx = new AudioContextClass();

      // #583: outside a user gesture iOS creates the context 'suspended', and
      // createMediaElementSource below would move both decks into it for good:
      // the song keeps playing, silently, until a resume finally sticks. Without
      // a live gesture, only build the graph on a context that already runs
      // (desktop browsers allow that once the page has been used); otherwise
      // leave the decks on their plain elements until the next tap.
      if (ctx.state !== 'running' && !hasTransientUserActivation()) {
        console.warn(`[WEB AUDIO] Not creating the graph outside a tap: context would start "${ctx.state}" (#583)`);
        Promise.resolve().then(() => ctx.close?.()).catch(() => { /* already closed */ });
        return false;
      }

      audioContextRef.current = ctx;
      lastSampleRateRef.current = ctx.sampleRate;

      const gainA = ctx.createGain();
      const gainB = ctx.createGain();
      const masterGain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.8;

      const merge = ctx.createGain();
      const sourceA = ctx.createMediaElementSource(deckA);
      const sourceB = ctx.createMediaElementSource(deckB);

      // Wire: source → deckGain → merge → {masterGain → destination, analyser}
      sourceA.connect(gainA);
      sourceB.connect(gainB);
      gainA.connect(merge);
      gainB.connect(merge);
      merge.connect(masterGain);
      merge.connect(analyser);
      masterGain.connect(ctx.destination);
      masterConnectedRef.current = true;

      gainA.gain.value = 1.0;
      gainB.gain.value = 0.0;

      // Silent keep-alive oscillator: see startKeepAlive. Graph setup runs inside a play tap.
      startKeepAlive(ctx);

      // Lock element.volume — all volume control goes through GainNodes
      deckA.volume = 1.0;
      deckB.volume = 1.0;

      gainARef.current = gainA;
      gainBRef.current = gainB;
      masterGainRef.current = masterGain;
      analyserRef.current = analyser;
      deckAElementRef.current = deckA;
      deckBElementRef.current = deckB;

      setIsInitialized(true);
      console.log(`[WEB AUDIO] Graph initialized successfully sampleRate=${ctx.sampleRate} pbA=${deckA.playbackRate} pbB=${deckB.playbackRate}`);
      return true;
    } catch (err) {
      console.error('[WEB AUDIO] Failed to initialize graph:', err);
      return false;
    }
  }, [isInitialized, startKeepAlive]);

  // Keep-alive only while the player plays (#444). Paused or at the end of the queue it stops after a
  // grace period, so iOS can suspend a hidden page instead of keeping it alive for hours.
  useEffect(() => {
    if (!isInitialized) return;
    const clearStopTimer = () => {
      if (keepAliveStopTimerRef.current) {
        clearTimeout(keepAliveStopTimerRef.current);
        keepAliveStopTimerRef.current = null;
      }
    };
    const apply = (playing: boolean) => {
      if (playing) {
        clearStopTimer();
        const ctx = audioContextRef.current;
        if (ctx) startKeepAlive(ctx);
        return;
      }
      if (!keepAliveRef.current || keepAliveStopTimerRef.current) return;
      keepAliveStopTimerRef.current = setTimeout(() => {
        keepAliveStopTimerRef.current = null;
        if (!useAudioStore.getState().isPlaying) stopKeepAlive();
      }, KEEP_ALIVE_GRACE_MS);
    };
    apply(useAudioStore.getState().isPlaying);
    const unsub = useAudioStore.subscribe((s, prev) => {
      if (s.isPlaying !== prev.isPlaying) apply(s.isPlaying);
    });
    return () => {
      unsub();
      clearStopTimer();
    };
  }, [isInitialized, startKeepAlive, stopKeepAlive]);

  // --- Gain ramp scheduling ---

  const scheduleGainRamp = useCallback((
    deck: 'A' | 'B',
    target: number,
    durationSec: number,
    curve: 'linear' | 'equalpower' = 'linear',
  ) => {
    const ctx = audioContextRef.current;
    const gain = getGainNode(deck);
    if (!ctx || !gain) return;

    const now = ctx.currentTime;
    const param = gain.gain;

    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);

    if (curve === 'linear' || durationSec <= 0) {
      if (durationSec <= 0) param.setValueAtTime(target, now);
      else param.linearRampToValueAtTime(target, now + durationSec);
      return;
    }

    // Equal power: segmented linearRamps (cancellable, unlike setValueCurveAtTime)
    const SEGMENTS = 20;
    const startValue = param.value;
    for (let i = 1; i <= SEGMENTS; i++) {
      const t = i / SEGMENTS;
      param.linearRampToValueAtTime(
        equalPowerValue(startValue, target, t),
        now + t * durationSec,
      );
    }
  }, [getGainNode]);

  const cancelGainRamp = useCallback((deck: 'A' | 'B') => {
    const ctx = audioContextRef.current;
    const gain = getGainNode(deck);
    if (!ctx || !gain) return;
    const now = ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
  }, [getGainNode]);

  const setGainImmediate = useCallback((deck: 'A' | 'B', value: number) => {
    const ctx = audioContextRef.current;
    const gain = getGainNode(deck);
    if (!ctx || !gain) return;
    const now = ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(value, now);
  }, [getGainNode]);

  const getGainValue = useCallback((deck: 'A' | 'B'): number => {
    const gain = getGainNode(deck);
    if (!gain) return deck === 'A' ? 1 : 0;
    return gain.gain.value;
  }, [getGainNode]);

  // --- Master volume ---

  const setMasterVolume = useCallback((volume: number) => {
    const ctx = audioContextRef.current;
    const master = masterGainRef.current;
    if (!ctx || !master) return;
    master.gain.setValueAtTime(volume, ctx.currentTime);
  }, []);

  // --- Context resume ---

  const resumeContext = useCallback(async (): Promise<boolean> => {
    const ctx = audioContextRef.current;
    if (!ctx) return true;

    if (ctx.state === 'suspended' || (ctx.state as string) === 'interrupted') {
      console.log(`[WEB AUDIO] Context state="${ctx.state}" — attempting resume`);
      try {
        await Promise.race([
          ctx.resume(),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('resume timeout')), 2000)),
        ]);
        console.log('[WEB AUDIO] Context resumed successfully');
      } catch (err) {
        console.warn(`[WEB AUDIO] Resume failed/timed out: ${(err as Error).message}`);
      }
    }
    return true;
  }, []);

  // --- #451: dead output after another app took the audio session ---
  //
  // iOS can take the session away (another app, Siri, a call) without any
  // AudioContext statechange: the context still says 'running', the element
  // plays, nothing is heard; only an interrupt → running bounce revives it.
  // Bounce it ourselves, but ONLY inside the user's own play tap and only when
  // the page has been away since the last real bounce. Never automatically:
  // the automatic version (#170) stole the session from other apps.
  const kickOutput = useCallback(() => {
    const ctx = audioContextRef.current;
    if (!ctx || !outputSuspectRef.current) return;
    if ((ctx.state as string) !== 'running') return; // resumeContext handles the other states
    outputSuspectRef.current = false;
    console.log('[WEB AUDIO] Play tap after the page was away — bouncing the context to revive the output (#451)');
    ctx.suspend()
      .then(() => ctx.resume())
      .catch((err) => console.warn('[WEB AUDIO] Output bounce failed:', (err as Error).message));
  }, []);

  // --- Output self-heal: context running, music playing, output cut ---
  //
  // iOS can deliver the interrupt/running pair so the disconnect lands after
  // the reconnect (seen 2026-11-25: 'instant restore' logged before 'masterGain
  // disconnected'). The context then reads 'running', the element plays, and
  // nothing is heard until some later interrupt happens to reconnect it (a
  // visibility change). Nothing calls ctx.resume() here (that stole the iOS
  // session in #170); it only rewires our own node inside a running context.
  useEffect(() => {
    if (!isInitialized) return;
    const heal = (why: string) => {
      const ctx = audioContextRef.current;
      const master = masterGainRef.current;
      if (!ctx || !master || masterConnectedRef.current) return;
      if ((ctx.state as string) !== 'running') return;
      const deckA = deckAElementRef.current;
      const deckB = deckBElementRef.current;
      const playing = (d: HTMLAudioElement | null) =>
        !!d && !d.paused && !!d.currentSrc && d.networkState !== HTMLMediaElement.NETWORK_EMPTY;
      if (!useAudioStore.getState().isPlaying && !playing(deckA) && !playing(deckB)) return;
      console.log(`[WEB AUDIO] Output was cut while playing (${why}) — reconnecting masterGain`);
      const userVolume = useAudioStore.getState().volume ?? 1.0;
      try { master.gain.cancelScheduledValues(0); } catch { /* none */ }
      master.gain.setValueAtTime(0.001, ctx.currentTime);
      try { master.connect(ctx.destination); } catch { /* already connected */ }
      masterConnectedRef.current = true;
      master.gain.exponentialRampToValueAtTime(Math.max(userVolume, 0.001), ctx.currentTime + 0.25);
    };
    const id = setInterval(() => heal('check'), 2000);
    // Pressing play (or a new song starting) heals at once, not on the next tick.
    const unsub = useAudioStore.subscribe((st, prev) => {
      if (st.isPlaying && (!prev.isPlaying || st.currentSongIndex !== prev.currentSongIndex)) {
        setTimeout(() => heal('play'), 300);
      }
    });
    return () => {
      clearInterval(id);
      unsub();
    };
  }, [isInitialized]);

  // --- Periodic AudioContext health check ---
  //
  // Browsers may suspend the AudioContext silently (tab backgrounding, autoplay
  // policy enforcement, resource reclamation). Once routed through
  // createMediaElementSource, audio ONLY flows through the Web Audio graph —
  // a suspended context means silence even though HTMLAudioElement keeps playing.
  //
  // This watchdog checks every 5s and auto-resumes if music should be audible.
  useEffect(() => {
    if (!isInitialized) return;

    const intervalId = setInterval(() => {
      const ctx = audioContextRef.current;
      if (!ctx) return;

      const state = ctx.state as string;
      if (state === 'running') return;

      // Only auto-resume if something should be playing
      const { isPlaying } = useAudioStore.getState();
      const deckA = deckAElementRef.current;
      const deckB = deckBElementRef.current;
      const eitherDeckPlaying = (deckA && !deckA.paused) || (deckB && !deckB.paused);

      if ((isPlaying || eitherDeckPlaying) && !recentlyUserPaused() && !externalAudioOwner()) {
        console.log(`[WEB AUDIO] Health check: context "${state}" but audio should be playing — resuming`);
        ctx.resume().catch((err) =>
          console.warn('[WEB AUDIO] Health check resume failed:', (err as Error).message));
      } else if (recentlyUserPaused()) {
        console.log('[WEB AUDIO] Recovery suppressed — recent user pause');
      }
    }, 5000);

    return () => clearInterval(intervalId);
  }, [isInitialized]);

  // --- iOS AudioContext state recovery ---
  //
  // When audio is routed through createMediaElementSource, iOS may
  // suspend/interrupt the AudioContext (screen lock, background, call).
  //
  // Key invariant: NEVER pause HTMLAudioElements — iOS can keep playing in
  // the background via MediaSession. Pausing kills background playback.
  //
  // On interrupted: disconnect masterGain → destination so any pipeline
  // transient (pitch/speed artifact) during the state bounce is inaudible.
  //
  // On running: reconnect masterGain (gain=0), then fade in after a brief
  // settle. Resume paused decks if needed, resync on long interruptions.
  useEffect(() => {
    const ctx = audioContextRef.current;
    if (!ctx) return;

    /** Find the deck with a real audio source and current progress. */
    const findActiveDeck = (): { deck: HTMLAudioElement; label: string; paused: boolean } | null => {
      const deckA = deckAElementRef.current;
      const deckB = deckBElementRef.current;
      for (const [el, label] of [[deckA, 'A'], [deckB, 'B']] as const) {
        if (hasRealSong(el) && el!.currentTime > 0) {
          return { deck: el!, label, paused: el!.paused };
        }
      }
      return null;
    };

    /** Smoothly ramp masterGain from 0 → userVolume after an optional delay. */
    const fadeInMaster = (delayMs: number) => {
      const master = masterGainRef.current;
      if (!master) return;
      const userVolume = useAudioStore.getState().volume ?? 1.0;
      const FADE_MS = 250;

      const doFade = () => {
        if (!master) return;
        const now = ctx.currentTime;
        // Start from a tiny non-zero value to avoid the hard 0→signal discontinuity
        // that causes clicks. Use exponential ramp for a natural fade curve.
        master.gain.setValueAtTime(0.001, now);
        master.gain.exponentialRampToValueAtTime(
          Math.max(userVolume, 0.001), now + FADE_MS / 1000,
        );
        console.log(`[WEB AUDIO] Fading in masterGain to ${userVolume} over ${FADE_MS}ms`);
      };

      if (delayMs > 0) setTimeout(doFade, delayMs);
      else doFade();
    };

    /** Attempt ctx.resume() if not already running. */
    const nudgeResume = () => {
      if ((ctx.state as string) !== 'running') {
        ctx.resume().catch(() => {});
      }
    };

    const handleStateChange = () => {
      const state = ctx.state as string; // iOS adds 'interrupted'

      if (state === 'interrupted' || state === 'suspended') {
        // The Transition Lab owns the audio (#438): leave this context be. Resuming it takes
        // iOS's audio session from the Lab's context, and the Lab resuming takes it back,
        // a tug-of-war rather than a recovery. Nothing was playing here to recover.
        if (externalAudioOwner()) {
          wasPlayingBeforeInterruptRef.current = false;
          if (resumeIntervalRef.current) {
            clearInterval(resumeIntervalRef.current);
            resumeIntervalRef.current = null;
          }
          console.log(`[WEB AUDIO] Context ${state} while the Lab owns the audio — not resuming`);
          return;
        }

        // Cancel any pending wasPlaying clear — we're back in interrupt
        if (clearWasPlayingTimerRef.current) {
          clearTimeout(clearWasPlayingTimerRef.current);
          clearWasPlayingTimerRef.current = null;
        }

        // Capture playback intent before store is corrupted
        const storeState = useAudioStore.getState();
        const deckA = deckAElementRef.current;
        const deckB = deckBElementRef.current;
        // Only a deck with a song in it counts. On visibility return something play()s the empty
        // spare deck (src=NONE, networkState EMPTY); counting it as "playing" re-armed recovery
        // after a user pause, and the next interrupt resumed the song you had paused.
        const deckHasMusic = (d: HTMLAudioElement | null) =>
          !!d && !d.paused && !!d.currentSrc && d.networkState !== HTMLMediaElement.NETWORK_EMPTY;
        const eitherPlaying = deckHasMusic(deckA) || deckHasMusic(deckB);
        if ((storeState.isPlaying || eitherPlaying) && !recentlyUserPaused()) {
          wasPlayingBeforeInterruptRef.current = true;
        }

        if (interruptedAtRef.current === 0) {
          interruptedAtRef.current = Date.now();
        }

        // Publish interrupt timestamp so usePlaybackStateSync doesn't
        // cement a false pause during rapid AudioContext state bounces.
        useAudioStore.setState({ _lastAudioContextInterrupt: Date.now() });

        // Disconnect masterGain from destination to prevent pitch-shifted audio
        // when the context transitions back to running through the Web Audio graph.
        //
        // CRITICAL: Do NOT set element.volume=0 here. When AudioContext is
        // interrupted, iOS releases createMediaElementSource and routes audio
        // directly through the HTMLAudioElement. Setting volume=0 kills that
        // direct path, which stops background audio AND removes media controls
        // from the lock screen. The element must stay at volume=1 so iOS can
        // continue playing audio in the background.
        {
          const m = masterGainRef.current;
          if (m) {
            try { m.disconnect(); } catch { /* already disconnected */ }
            masterConnectedRef.current = false;
          }
        }

        console.log(`[WEB AUDIO] Context ${state} — wasPlaying=${wasPlayingBeforeInterruptRef.current}, sampleRate=${ctx.sampleRate}, pbA=${deckA?.playbackRate ?? '?'} pbB=${deckB?.playbackRate ?? '?'}, masterGain disconnected (elements untouched)`);

        // Persistent resume retry — iOS may not allow resume immediately after
        // interrupt. Instead of a fixed set of timeouts that can all expire while
        // the system hasn't settled, use a setInterval that keeps trying until
        // the context reaches 'running' (at which point the statechange handler
        // fires and runs the recovery path).
        if (resumeIntervalRef.current) clearInterval(resumeIntervalRef.current);
        nudgeResume(); // immediate first attempt
        resumeIntervalRef.current = setInterval(() => {
          if ((ctx.state as string) === 'running') {
            if (resumeIntervalRef.current) {
              clearInterval(resumeIntervalRef.current);
              resumeIntervalRef.current = null;
            }
            return;
          }
          console.log(`[WEB AUDIO] Retry resume — context still ${ctx.state}`);
          nudgeResume();
        }, 2000);

      } else if (state === 'running') {
        // A real interrupt → running bounce: the output is rebuilt (#451)
        if (interruptedAtRef.current > 0) outputSuspectRef.current = false;
        // Clear the persistent resume interval — context is running now
        if (resumeIntervalRef.current) {
          clearInterval(resumeIntervalRef.current);
          resumeIntervalRef.current = null;
        }

        const shouldResume = (wasPlayingBeforeInterruptRef.current || useAudioStore.getState().isPlaying)
          && !recentlyUserPaused() && !externalAudioOwner(); // the Lab owns the audio: don't restart the player (#438)
        if (recentlyUserPaused()) {
          console.log('[WEB AUDIO] Recovery suppressed — recent user pause');
        }
        const interruptDuration = interruptedAtRef.current > 0
          ? Date.now() - interruptedAtRef.current : 0;
        interruptedAtRef.current = 0;
        const needsResync = interruptDuration > 500;

        const prevRate = lastSampleRateRef.current;
        const currentRate = ctx.sampleRate;
        const rateChanged = prevRate != null && prevRate !== currentRate;
        if (rateChanged) {
          console.warn(`[WEB AUDIO] ⚠️ sampleRate changed across interrupt: ${prevRate} → ${currentRate} (likely pitch-shift root cause)`);
        }
        lastSampleRateRef.current = currentRate;
        const dA = deckAElementRef.current;
        const dB = deckBElementRef.current;
        const pbA = dA?.playbackRate ?? 1;
        const pbB = dB?.playbackRate ?? 1;
        if (pbA !== 1 || pbB !== 1) {
          console.warn(`[WEB AUDIO] ⚠️ playbackRate drift on resume: pbA=${pbA} pbB=${pbB} (likely pitch-shift root cause)`);
        }
        console.log(`[WEB AUDIO] Context running — shouldResume=${shouldResume}, interruptMs=${interruptDuration}, needsResync=${needsResync}, sampleRate=${currentRate}${rateChanged ? ' (CHANGED)' : ''}, pbA=${pbA} pbB=${pbB}`);

        // Fast path for sub-500ms iOS state bounces. The full recovery
        // sequence below — element-volume toggle + masterGain disconnect +
        // 250ms fade-in — was designed for real suspensions. For any
        // bounce that's not long enough to warrant the hard-resync path
        // (>500ms, `needsResync=true` below) the recovery itself is
        // louder than the actual interrupt would be: the 250ms fade
        // forces the Bluetooth A2DP codec to re-establish its time base,
        // and the first ~200ms after resume plays at a perceptibly
        // altered tempo (= "pitch shift" reported on screen-lock).
        //
        // The threshold was originally 100ms based on the first wave of
        // observations (21–65ms bounces). Real-world iOS produces bounces
        // anywhere in 20–500ms (observed 25, 98, 298ms in one session) —
        // anything in that window was getting the audible recovery.
        // Aligning the threshold with `needsResync` means: short bounce →
        // instant restore, real suspension → hard resync, no audible
        // middle ground.
        if (interruptDuration > 0 && interruptDuration < 500) {
          console.log(`[WEB AUDIO] Short interrupt (${interruptDuration}ms) — instant restore, skipping fade/element-toggle`);
          const masterFast = masterGainRef.current;
          if (masterFast) {
            try { masterFast.gain.cancelScheduledValues(0); } catch { /* no scheduled values */ }
            try { masterFast.connect(ctx.destination); } catch { /* already connected */ }
            masterConnectedRef.current = true;
            const userVolume = useAudioStore.getState().volume ?? 1.0;
            masterFast.gain.setValueAtTime(userVolume, ctx.currentTime);
          }
          if (shouldResume) {
            if (!useAudioStore.getState().isPlaying) {
              useAudioStore.getState().setIsPlaying(true);
            }
            if (clearWasPlayingTimerRef.current) clearTimeout(clearWasPlayingTimerRef.current);
            clearWasPlayingTimerRef.current = setTimeout(() => {
              wasPlayingBeforeInterruptRef.current = false;
              clearWasPlayingTimerRef.current = null;
            }, 3000);
          } else {
            wasPlayingBeforeInterruptRef.current = false;
          }
          return;
        }

        // Recovery sequence (order matters):
        // 1. Briefly mute elements — prevents pitch artifact during graph reconnect.
        //    Elements were left at volume=1 during interrupted state (for background
        //    audio), so we mute them now just for the reconnection transition.
        const deckA = deckAElementRef.current;
        const deckB = deckBElementRef.current;
        if (deckA) deckA.volume = 0;
        if (deckB) deckB.volume = 0;

        // 2. Reconnect masterGain at gain=0
        const master = masterGainRef.current;
        if (master) {
          try { master.gain.cancelScheduledValues(0); } catch { /* no scheduled values */ }
          master.gain.setValueAtTime(0, ctx.currentTime);
          try { master.connect(ctx.destination); } catch { /* already connected */ }
          masterConnectedRef.current = true;
        }

        // 3. Restore element volumes after brief settle (graph is now connected,
        //    masterGain=0 masks any transient)
        setTimeout(() => {
          if (deckA) deckA.volume = 1;
          if (deckB) deckB.volume = 1;
        }, 50);

        if (shouldResume) {
          // Delay clearing wasPlaying so rapid interrupt cycles don't lose the signal.
          if (clearWasPlayingTimerRef.current) clearTimeout(clearWasPlayingTimerRef.current);
          clearWasPlayingTimerRef.current = setTimeout(() => {
            wasPlayingBeforeInterruptRef.current = false;
            clearWasPlayingTimerRef.current = null;
          }, 3000);

          if (!useAudioStore.getState().isPlaying) {
            useAudioStore.getState().setIsPlaying(true);
          }

          const active = findActiveDeck();

          // 3. Fade in masterGain — the only audible transition
          if (active && needsResync && !nothingYet(active.deck)) {
            // Long interruption (app switch) — the audio pipeline stays pitch-shifted
            // for seconds after a simple seek. Force a full source reload to reset it:
            // save position → reload src → seek → play → fade in.
            const savedTime = active.deck.currentTime;
            const src = active.deck.src;
            console.log(`[WEB AUDIO] Hard resync deck ${active.label} at ${savedTime.toFixed(1)}s`);
            active.deck.pause();
            active.deck.src = src;
            active.deck.currentTime = savedTime;
            active.deck.play().catch((err) =>
              console.warn(`[WEB AUDIO] Resume deck ${active.label} failed:`, err.message));
            // Keep element muted until pipeline stabilizes from reload
            const dA = deckAElementRef.current;
            const dB = deckBElementRef.current;
            if (dA) dA.volume = 0;
            if (dB) dB.volume = 0;
            // Wait for pipeline to settle, then unmute and fade
            setTimeout(() => {
              if (dA) dA.volume = 1;
              if (dB) dB.volume = 1;
              fadeInMaster(0);
            }, 300);
          } else {
            if (active?.paused) {
              active.deck.play().catch((err) =>
                console.warn(`[WEB AUDIO] Resume deck ${active.label} failed:`, err.message));
            }
            // Quick bounce (lock screen) — immediate fade
            fadeInMaster(0);
          }
        } else {
          wasPlayingBeforeInterruptRef.current = false;
          // Not playing — just restore master gain
          const userVolume = useAudioStore.getState().volume ?? 1.0;
          if (master) {
            master.gain.setValueAtTime(userVolume, ctx.currentTime);
          }
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      // Back from away: the session may have been taken meanwhile (#451)
      outputSuspectRef.current = true;
      const state = ctx.state as string;
      const visDA = deckAElementRef.current;
      const visDB = deckBElementRef.current;
      console.log(`[WEB AUDIO] Visibility returned, context ${state} sampleRate=${ctx.sampleRate} pbA=${visDA?.playbackRate ?? '?'} pbB=${visDB?.playbackRate ?? '?'}`);

      // The Transition Lab owns the audio: leave this context alone (#438)
      if (externalAudioOwner()) return;

      if (state === 'suspended' || state === 'interrupted') {
        console.log(`[WEB AUDIO] Context ${state} — attempting resume`);
        ctx.resume().catch((err) =>
          console.warn('[WEB AUDIO] Resume on visibility failed:', err));
      }

      // CRITICAL: The interrupted handler disconnects masterGain and sets
      // element.volume=0 to prevent pitch artifacts. If the context is already
      // 'running' when visibility returns (e.g. lock/unlock recovered it), the
      // statechange handler may have already fired before this event, leaving
      // audio silently connected but volumes at 0. Do a full reconnection check.
      // Also handles the case where ctx.resume() above succeeds synchronously.
      setTimeout(() => {
        const currentState = ctx.state as string;
        if (currentState !== 'running') return;

        const master = masterGainRef.current;
        const deckA = deckAElementRef.current;
        const deckB = deckBElementRef.current;
        const shouldBeAudible = (wasPlayingBeforeInterruptRef.current || useAudioStore.getState().isPlaying) && !recentlyUserPaused();
        if (recentlyUserPaused()) {
          console.log('[WEB AUDIO] Recovery suppressed — recent user pause');
        }

        // masterGain cut off (the interrupted handler disconnects it) or left at 0
        const needsReconnect = master && (!masterConnectedRef.current || master.gain.value === 0);

        if (needsReconnect && shouldBeAudible) {
          const visInterruptDuration = interruptedAtRef.current > 0
            ? Date.now() - interruptedAtRef.current : 0;
          const visNeedsResync = visInterruptDuration > 500;
          console.log(`[WEB AUDIO] Visibility recovery: reconnecting audio graph (interruptMs=${visInterruptDuration}, hardResync=${visNeedsResync})`);

          // Reconnect masterGain
          try { master.gain.cancelScheduledValues(0); } catch { /* no scheduled values */ }
          master.gain.setValueAtTime(0, ctx.currentTime);
          try { master.connect(ctx.destination); } catch { /* already connected */ }
          masterConnectedRef.current = true;

          // Ensure store says playing
          if (!useAudioStore.getState().isPlaying) {
            useAudioStore.getState().setIsPlaying(true);
          }

          const active = findActiveDeck();

          if (active && visNeedsResync && !nothingYet(active.deck)) {
            // Long interruption — do hard resync to fix pitch artifacts
            // (same logic as the statechange handler)
            if (deckA) deckA.volume = 0;
            if (deckB) deckB.volume = 0;
            const savedTime = active.deck.currentTime;
            const src = active.deck.src;
            console.log(`[WEB AUDIO] Visibility hard resync deck ${active.label} at ${savedTime.toFixed(1)}s`);
            active.deck.pause();
            active.deck.src = src;
            active.deck.currentTime = savedTime;
            active.deck.play().catch((err) =>
              console.warn(`[WEB AUDIO] Visibility resume deck ${active.label} failed:`, err.message));
            setTimeout(() => {
              if (deckA) deckA.volume = 1;
              if (deckB) deckB.volume = 1;
              fadeInMaster(0);
            }, 300);
          } else {
            // Short interruption — just restore volumes and fade in
            if (deckA) deckA.volume = 1;
            if (deckB) deckB.volume = 1;

            // Resume any paused deck
            if (active?.paused) {
              active.deck.play().catch((err) =>
                console.warn(`[WEB AUDIO] Visibility resume deck ${active.label} failed:`, err.message));
            }

            // Fade in
            fadeInMaster(50);
          }

          // Clear wasPlaying after recovery
          if (clearWasPlayingTimerRef.current) clearTimeout(clearWasPlayingTimerRef.current);
          clearWasPlayingTimerRef.current = setTimeout(() => {
            wasPlayingBeforeInterruptRef.current = false;
            clearWasPlayingTimerRef.current = null;
          }, 3000);
        }
      }, 300); // Brief delay to let ctx.resume() settle
    };

    ctx.addEventListener('statechange', handleStateChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // When the user intentionally pauses, clear the wasPlaying flag so iOS
    // interrupt recovery doesn't override the pause.
    const unsubPause = useAudioStore.subscribe((s, prev) => {
      if (s._userPauseAt !== prev._userPauseAt) {
        wasPlayingBeforeInterruptRef.current = false;
        if (clearWasPlayingTimerRef.current) {
          clearTimeout(clearWasPlayingTimerRef.current);
          clearWasPlayingTimerRef.current = null;
        }
      }
    });

    return () => {
      ctx.removeEventListener('statechange', handleStateChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unsubPause();
      if (resumeIntervalRef.current) {
        clearInterval(resumeIntervalRef.current);
        resumeIntervalRef.current = null;
      }
    };
  }, [isInitialized]);

  return {
    audioContextRef,
    gainARef,
    gainBRef,
    analyserRef,
    isInitialized,
    initializeGraph,
    scheduleGainRamp,
    cancelGainRamp,
    setGainImmediate,
    getGainValue,
    setMasterVolume,
    resumeContext,
    kickOutput,
  };
}
