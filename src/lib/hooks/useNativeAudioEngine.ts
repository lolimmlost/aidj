import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { scrobbleSong, scrobbleAtThreshold } from '@/lib/services/navidrome';
import { NativeAudio, isNativeAudioAvailable, type NativeTrack } from '@/lib/mobile/native-audio';
import { nativeLog, nativeProblem, isProblemDiagnostic, tagNativeSession } from '@/lib/mobile/native-telemetry';
import type { Song } from './useDualDeckAudio';

/**
 * iOS native playback engine (#165, #166).
 *
 * Inside the Capacitor shell, playback runs in AVPlayer (NativeAudioPlugin)
 * instead of the two <audio> decks + Web Audio graph, so it survives the
 * screen lock, backgrounding and network changes. PlayerBar turns the web
 * engine's hooks off (`enabled: false`) and mounts this one instead.
 *
 * The store stays the source of truth for WHAT to play: taps in the library,
 * AI DJ, autoplay and remote commands change playlist / currentSongIndex /
 * isPlaying, and this hook makes native follow (play, pause, resume, cut to a
 * picked song).
 *
 * Native owns WHEN to move on: iOS suspends the WKWebView's JS while the phone
 * is locked, so JS can't time a crossfade there. This hook keeps native's queue
 * (the next few songs, the crossfade length, the repeat mode) current; native
 * crossfades / advances / repeats by itself and reports `trackChanged`, which
 * this hook replays into the store (nextSong → skip/listen-through signals, AI
 * DJ), scrobbles and listening history whenever JS runs again.
 */

export function isNativeAudioMode(): boolean {
  return typeof window !== 'undefined' && isNativeAudioAvailable();
}

interface Snapshot { currentTime: number; duration: number; songId: string | null }

export interface UseNativeAudioEngineOptions {
  enabled: boolean;
  currentSongIdRef: React.MutableRefObject<string | null>;
  playbackSnapshotRef: React.MutableRefObject<Snapshot>;
  scrobbleThresholdReachedRef: React.MutableRefObject<boolean>;
  hasScrobbledRef: React.MutableRefObject<boolean>;
  setIsLoading: (v: boolean) => void;
  queryClient: QueryClient;
  recordListeningHistory: (
    song: Song | null,
    songId: string | null,
    playDuration?: number,
    songDuration?: number,
    userInitiatedSkip?: boolean,
  ) => void;
  /** Lock-screen / headset next and previous go through the same handlers as the buttons. */
  onRemoteNext: () => void;
  onRemotePrevious: () => void;
}

/**
 * How many upcoming songs native holds. JS is suspended while the phone is
 * locked, so this is how long a locked session can run without it (8 ran out
 * after ~30 min). Each entry is only metadata + a stream URL.
 */
export const NATIVE_QUEUE_LENGTH = 50;

/** With AI DJ on, keep at least this many songs queued while JS can still run. */
export const NATIVE_AI_DJ_MIN_AHEAD = 8;

/** Gap between position ticks that means JS was suspended (phone locked, app in background). */
export const JS_SUSPENDED_GAP_MS = 15_000;

export function toNativeTrack(song: Song, origin = window.location.origin): NativeTrack {
  const url = /^https?:\/\//.test(song.url) ? song.url : `${origin}${song.url}`;
  return {
    id: song.id,
    url,
    title: song.title || song.name || 'Unknown',
    artist: song.artist || '',
    album: song.album,
    durationSec: song.duration && song.duration > 0 ? song.duration : undefined,
  };
}

/**
 * The songs after the current one, in play order.
 *
 * On repeat-all the list keeps cycling through the whole playlist (the current
 * song included on later laps) up to `max`: JS is suspended while the phone is
 * locked, so a queue that stopped after one lap would end a locked repeat-all
 * session of a short playlist after one pass. Native drops what it already
 * played by the first match of its current song id, so repeats are safe.
 */
export function upcomingForNative(
  playlist: Song[],
  currentIndex: number,
  repeatMode: 'off' | 'all' | 'one',
  max = NATIVE_QUEUE_LENGTH,
): Song[] {
  if (currentIndex < 0 || currentIndex >= playlist.length || playlist.length < 2) return [];
  if (repeatMode !== 'all') return playlist.slice(currentIndex + 1, currentIndex + 1 + max);
  const out: Song[] = [];
  for (let i = 1; out.length < max; i++) out.push(playlist[(currentIndex + i) % playlist.length]);
  return out;
}

/**
 * In native mode the web page must not make sound: WebKit's audio shares the
 * app's AVAudioSession, so any <audio>/<video> or AudioContext starting would
 * interrupt AVPlayer. Report it (with where it came from) if it happens.
 */
export function watchWebAudio(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const caller = () => (new Error().stack ?? '').split('\n').slice(2, 6).map((l) => l.trim()).join(' | ');
  const onPlay = (ev: Event) => {
    const el = ev.target as HTMLMediaElement | null;
    if (!el || !('currentSrc' in el)) return;
    nativeProblem('web media element played in native mode', { tag: el.tagName.toLowerCase(), src: (el.currentSrc || '').slice(0, 80) });
  };
  document.addEventListener('play', onPlay, true);
  const Original = window.AudioContext;
  if (Original) {
    const Watched = function (this: unknown, ...args: ConstructorParameters<typeof AudioContext>) {
      nativeProblem('AudioContext created in native mode', { caller: caller() });
      return new Original(...args);
    } as unknown as typeof AudioContext;
    Watched.prototype = Original.prototype;
    window.AudioContext = Watched;
  }
  return () => {
    document.removeEventListener('play', onPlay, true);
    if (Original) window.AudioContext = Original;
  };
}

export function useNativeAudioEngine(opts: UseNativeAudioEngineOptions): void {
  const { enabled } = opts;
  // Latest callbacks/refs without re-subscribing.
  const optsRef = useRef(opts);
  // eslint-disable-next-line react-hooks/refs -- latest-ref pattern
  optsRef.current = opts;

  /** Song id native is currently playing. */
  const loadedIdRef = useRef<string | null>(null);
  /** What we last asked native for: true = play, false = pause. */
  const wantsRef = useRef(false);
  /** Position to apply once the newly started song reports its first tick. */
  const pendingSeekRef = useRef<{ songId: string; sec: number } | null>(null);
  /** Last queue pushed to native, to skip identical pushes. */
  const lastQueueKeyRef = useRef('');
  /** Wall-clock time of the last position tick, to spot JS suspensions. */
  const lastTickAtRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let ready = false;
    /** True while replaying a native transition into the store (sync once at the end). */
    let catchingUp = false;

    const resetPerSong = (song: Song) => {
      const o = optsRef.current;
      o.currentSongIdRef.current = song.id;
      o.hasScrobbledRef.current = false;
      o.scrobbleThresholdReachedRef.current = false;
      o.playbackSnapshotRef.current = { currentTime: 0, duration: song.duration || 0, songId: song.id };
    };

    const pushQueue = () => {
      if (!ready) return;
      const s = useAudioStore.getState();
      const current = s.playlist[s.currentSongIndex] as Song | undefined;
      const tracks = upcomingForNative(s.playlist as Song[], s.currentSongIndex, s.repeatMode).map((x) => toNativeTrack(x));
      const key = JSON.stringify([current?.id ?? null, s.crossfadeDuration, s.repeatMode, tracks.map((t) => t.id)]);
      topUpAIDJ();
      if (key === lastQueueKeyRef.current) return;
      lastQueueKeyRef.current = key;
      void NativeAudio.setQueue({
        tracks,
        currentSongId: current?.id ?? null,
        crossfadeSec: s.crossfadeDuration,
        repeatMode: s.repeatMode,
      })
        .then(() => nativeLog('info', 'queue', { current: current?.id, next: tracks.length, first: tracks[0]?.id, crossfadeSec: s.crossfadeDuration, repeat: s.repeatMode }))
        .catch((e) => nativeProblem('setQueue failed', { current: current?.id }, e));
    };

    /** Ask AI DJ to keep enough songs ahead for a locked session (it rate-limits itself). */
    const topUpAIDJ = () => {
      const s = useAudioStore.getState();
      if (!s.aiDJEnabled || s.aiDJIsLoading || s.currentSongIndex < 0) return;
      if (s.playlist.length - s.currentSongIndex - 1 >= NATIVE_AI_DJ_MIN_AHEAD) return;
      const aheadBefore = s.playlist.length - s.currentSongIndex - 1;
      const startedAt = Date.now();
      nativeLog('info', 'AI DJ top-up', { aheadBefore, hidden: document.visibilityState === 'hidden' });
      void s.monitorQueueForAIDJ({ minAhead: NATIVE_AI_DJ_MIN_AHEAD })
        .then(() => {
          const after = useAudioStore.getState();
          nativeLog('info', 'AI DJ top-up done', {
            aheadBefore,
            aheadAfter: after.playlist.length - after.currentSongIndex - 1,
            ms: Date.now() - startedAt,
            error: after.aiDJError ?? undefined,
          });
        })
        .catch((e) => nativeProblem('AI DJ top-up failed', { aheadBefore }, e));
    };

    const startSong = (song: Song, atSec: number) => {
      const store = useAudioStore.getState();
      loadedIdRef.current = song.id;
      wantsRef.current = true;
      pendingSeekRef.current = atSec > 0.5 ? { songId: song.id, sec: atSec } : null;
      store.setCurrentTime(atSec > 0.5 ? atSec : 0);
      store.setDuration(song.duration || 0);
      resetPerSong(song);
      optsRef.current.setIsLoading(true);
      nativeLog('info', 'play', { songId: song.id, title: song.title || song.name, fromSec: atSec > 0.5 ? Math.round(atSec) : 0 });
      void NativeAudio.play(toNativeTrack(song)).catch((e) => {
        nativeProblem('play failed', { songId: song.id }, e);
        optsRef.current.setIsLoading(false);
      });
    };

    /** Make native match the store. Called on every relevant store change. */
    const sync = () => {
      if (!ready || catchingUp) return;
      const s = useAudioStore.getState();
      const song = s.playlist[s.currentSongIndex] as Song | undefined;

      if (!song) {
        if (wantsRef.current) { wantsRef.current = false; void NativeAudio.pause(); }
        loadedIdRef.current = null;
        return;
      }

      if (loadedIdRef.current !== song.id) {
        if (s.isPlaying) {
          // A different song was picked (tap, skip, AI DJ, remote): cut to it.
          // Resume a saved position only for the very first load (reload / handoff).
          const resumeAt = loadedIdRef.current === null && s.currentTime > 0.5 ? s.currentTime : 0;
          startSong(song, resumeAt);
        } else {
          // Paused on a new song: load lazily when play is pressed.
          if (wantsRef.current) { wantsRef.current = false; void NativeAudio.pause(); }
          loadedIdRef.current = null;
          resetPerSong(song);
        }
        return;
      }

      if (s.isPlaying && !wantsRef.current) {
        wantsRef.current = true;
        nativeLog('info', 'resume', { songId: song.id });
        void NativeAudio.resume();
      } else if (!s.isPlaying && wantsRef.current) {
        wantsRef.current = false;
        nativeLog('info', 'pause', { songId: song.id });
        void NativeAudio.pause();
      }
    };

    const recordPlay = (songId: string, playDuration: number, songDuration: number) => {
      const o = optsRef.current;
      const song = (useAudioStore.getState().playlist as Song[]).find((x) => x.id === songId);
      if (!song) return;
      scrobbleSong(songId, true)
        .then(() => {
          o.queryClient.invalidateQueries({ queryKey: ['most-played-songs'] });
          o.queryClient.invalidateQueries({ queryKey: ['top-artists'] });
        })
        .catch(console.error);
      o.recordListeningHistory(song, songId, playDuration, songDuration);
    };

    void NativeAudio.prepare().then(() => {
      if (disposed) return;
      ready = true;
      tagNativeSession();
      nativeLog('info', 'prepared');
      sync();
      pushQueue();
    }).catch((e) => nativeProblem('prepare failed', {}, e));

    const unsubscribe = useAudioStore.subscribe((s, prev) => {
      const songChanged = s.playlist[s.currentSongIndex]?.id !== prev.playlist[prev.currentSongIndex]?.id;
      if (songChanged || s.isPlaying !== prev.isPlaying) sync();
      if (songChanged || s.playlist !== prev.playlist || s.currentSongIndex !== prev.currentSongIndex
          || s.crossfadeDuration !== prev.crossfadeDuration || s.repeatMode !== prev.repeatMode) {
        pushQueue();
      }
    });

    const handles = [
      NativeAudio.addListener('positionChange', (p) => {
        const o = optsRef.current;
        const s = useAudioStore.getState();
        const song = s.playlist[s.currentSongIndex] as Song | undefined;
        if (!song || p.songId !== song.id || loadedIdRef.current !== song.id) return;

        const now = Date.now();
        if (lastTickAtRef.current && now - lastTickAtRef.current > JS_SUSPENDED_GAP_MS) {
          nativeLog('info', 'js resumed', { gapSec: Math.round((now - lastTickAtRef.current) / 1000), songId: p.songId, positionSec: Math.round(p.positionSec) });
        }
        lastTickAtRef.current = now;

        const pending = pendingSeekRef.current;
        if (pending && pending.songId === song.id) {
          pendingSeekRef.current = null;
          void NativeAudio.seek({ positionSec: pending.sec });
          return;
        }

        const duration = p.durationSec > 0 ? p.durationSec : (song.duration || 0);
        s.setCurrentTime(p.positionSec);
        if (p.durationSec > 0 && Math.abs(p.durationSec - s.duration) > 0.5) s.setDuration(p.durationSec);
        o.playbackSnapshotRef.current = { currentTime: p.positionSec, duration, songId: song.id };
        o.setIsLoading(p.playerState === 'buffering' && wantsRef.current);
        if (duration <= 0 || p.positionSec > duration + 1) return;

        // Scrobble threshold (same rule as the web deck handler).
        const threshold = usePreferencesStore.getState().preferences.playbackSettings.scrobbleThreshold ?? 50;
        if (!o.scrobbleThresholdReachedRef.current && (p.positionSec / duration) * 100 >= threshold) {
          o.scrobbleThresholdReachedRef.current = true;
          scrobbleAtThreshold(song.id, duration - p.positionSec)
            .then(() => {
              o.queryClient.invalidateQueries({ queryKey: ['most-played-songs'] });
              o.queryClient.invalidateQueries({ queryKey: ['top-artists'] });
            })
            .catch(console.error);
        }
      }),

      // Native moved on by itself (possibly minutes ago, while JS was suspended).
      NativeAudio.addListener('trackChanged', (e) => {
        const o = optsRef.current;
        nativeLog('info', 'trackChanged', { reason: e.reason, from: e.previousSongId, to: e.songId, atSec: Math.round(e.previousPositionSec), ofSec: Math.round(e.previousDurationSec) });
        const s = useAudioStore.getState();
        if (e.reason === 'error') {
          // Not heard: no scrobble/history, and position 0 so nextSong counts no skip.
          nativeProblem('skipped unplayable song', { songId: e.previousSongId, next: e.songId, atSec: Math.round(e.previousPositionSec) });
          if (s.playlist[s.currentSongIndex]?.id === e.previousSongId) s.setCurrentTime(0);
        } else {
          recordPlay(e.previousSongId, e.previousPositionSec, e.previousDurationSec);
        }
        if (e.reason === 'repeat') {
          const song = s.playlist[s.currentSongIndex] as Song | undefined;
          if (song) resetPerSong(song);
          s.setCurrentTime(0);
          return;
        }
        // Let nextSong see how far the outgoing song got (skip / listen-through signals).
        if (e.reason !== 'error' && s.playlist[s.currentSongIndex]?.id === e.previousSongId) {
          s.setCurrentTime(e.previousPositionSec);
          s.setDuration(e.previousDurationSec);
        }
        loadedIdRef.current = e.songId; // so the store catching up doesn't restart it
        wantsRef.current = true;
        o.hasScrobbledRef.current = true;
        if (s.playlist[s.currentSongIndex]?.id !== e.songId) {
          catchingUp = true;
          try {
            useAudioStore.getState().nextSong();
            useAudioStore.getState().syncIndexToActiveSong(e.songId);
          } finally {
            catchingUp = false;
          }
        }
        const now = useAudioStore.getState();
        const song = now.playlist[now.currentSongIndex] as Song | undefined;
        if (song?.id === e.songId) {
          resetPerSong(song);
          now.setCurrentTime(0);
          now.setDuration(song.duration || 0);
        }
        // If the store landed elsewhere (queue changed meanwhile), follow the store.
        sync();
        pushQueue();
      }),

      // The native queue ran out: let the store decide (stop, AI DJ refill, ...).
      NativeAudio.addListener('trackEnded', (e) => {
        const o = optsRef.current;
        const s = useAudioStore.getState();
        const song = s.playlist[s.currentSongIndex] as Song | undefined;
        if (!song || e.songId !== song.id) return;
        nativeLog('warn', 'native queue ran out', { songId: e.songId, index: s.currentSongIndex, playlist: s.playlist.length });
        const snap = o.playbackSnapshotRef.current;
        if (!o.hasScrobbledRef.current) {
          o.hasScrobbledRef.current = true;
          recordPlay(song.id, snap.currentTime, snap.duration);
        }
        s.nextSong();
      }),

      NativeAudio.addListener('remoteCommand', (c) => {
        const o = optsRef.current;
        const s = useAudioStore.getState();
        nativeLog('info', 'remote', { command: c.command });
        switch (c.command) {
          case 'play':
            wantsRef.current = true; // native already resumed
            if (!s.isPlaying) s.setIsPlaying(true);
            break;
          case 'pause':
            wantsRef.current = false; // native already paused
            if (s.isPlaying) { s.markUserPause(); s.setIsPlaying(false); }
            break;
          case 'next':
            o.onRemoteNext();
            break;
          case 'previous':
            o.onRemotePrevious();
            break;
          case 'seek':
            if (c.positionSec != null) s.setCurrentTime(c.positionSec);
            break;
        }
      }),

      NativeAudio.addListener('audioStateChange', (st) => {
        nativeLog('info', 'state', { audioState: st.audioState, playerState: st.playerState, audible: st.isAudible });
      }),
      NativeAudio.addListener('recovery', (r) => {
        const attrs = { reason: r.reason, positionSec: Math.round(r.positionSec), retriesLeft: r.retriesLeft };
        if (r.retriesLeft <= 0) nativeProblem(`recovery: last retry (${r.reason})`, attrs);
        else nativeLog('warn', 'recovery', attrs);
      }),
      NativeAudio.addListener('diagnostic', (d) => {
        const attrs = { positionSec: Math.round(d.positionSec ?? 0), songId: d.songId || undefined };
        if (isProblemDiagnostic(d.message)) nativeProblem(d.message, attrs);
        else nativeLog('info', d.message, attrs);
      }),
    ];

    const removeTripwire = watchWebAudio();
    // Last chance before iOS suspends JS (lock / background): top up AI DJ.
    const onHidden = () => { if (document.visibilityState === 'hidden') topUpAIDJ(); };
    document.addEventListener('visibilitychange', onHidden);

    return () => {
      disposed = true;
      removeTripwire();
      document.removeEventListener('visibilitychange', onHidden);
      unsubscribe();
      handles.forEach((h) => void h.then((x) => x.remove()));
    };
  }, [enabled]);
}
