import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { scrobbleSong, scrobbleAtThreshold } from '@/lib/services/navidrome';
import { NativeAudio, isNativeAudioAvailable, type NativeTrack } from '@/lib/mobile/native-audio';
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

/** How many upcoming songs native holds, so a long locked session keeps going. */
export const NATIVE_QUEUE_LENGTH = 8;

const log = (...args: unknown[]) => console.log('[NATIVE]', ...args);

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

/** The songs after the current one, in play order (wrapping on repeat-all). */
export function upcomingForNative(
  playlist: Song[],
  currentIndex: number,
  repeatMode: 'off' | 'all' | 'one',
  max = NATIVE_QUEUE_LENGTH,
): Song[] {
  if (currentIndex < 0 || playlist.length < 2) return [];
  const out: Song[] = [];
  for (let i = currentIndex + 1; out.length < max; i++) {
    if (i >= playlist.length) {
      if (repeatMode !== 'all') break;
      i = 0;
      if (i === currentIndex) break;
    }
    if (i === currentIndex) break;
    out.push(playlist[i]);
  }
  return out;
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
      if (key === lastQueueKeyRef.current) return;
      lastQueueKeyRef.current = key;
      void NativeAudio.setQueue({
        tracks,
        currentSongId: current?.id ?? null,
        crossfadeSec: s.crossfadeDuration,
        repeatMode: s.repeatMode,
      }).catch((e) => console.error('[NATIVE] setQueue failed', e));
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
      log('play', song.id, song.title || song.name, atSec > 0.5 ? `from ${atSec.toFixed(1)}s` : '');
      void NativeAudio.play(toNativeTrack(song)).catch((e) => {
        console.error('[NATIVE] play failed', e);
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
        log('resume');
        void NativeAudio.resume();
      } else if (!s.isPlaying && wantsRef.current) {
        wantsRef.current = false;
        log('pause');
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
      log('prepared');
      sync();
      pushQueue();
    }).catch((e) => console.error('[NATIVE] prepare failed', e));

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
        log('trackChanged', e.reason, e.previousSongId, '→', e.songId);
        recordPlay(e.previousSongId, e.previousPositionSec, e.previousDurationSec);
        const s = useAudioStore.getState();
        if (e.reason === 'repeat') {
          const song = s.playlist[s.currentSongIndex] as Song | undefined;
          if (song) resetPerSong(song);
          s.setCurrentTime(0);
          return;
        }
        // Let nextSong see how far the outgoing song got (skip / listen-through signals).
        if (s.playlist[s.currentSongIndex]?.id === e.previousSongId) {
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
        log('trackEnded (queue empty)', e.songId);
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
        log('remote', c.command);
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
        log('state', st.audioState, st.playerState, `audible=${st.isAudible}`);
      }),
      NativeAudio.addListener('recovery', (r) => log('recovery', r.reason, `at ${r.positionSec.toFixed(1)}s`, `left ${r.retriesLeft}`)),
      NativeAudio.addListener('diagnostic', (d) => log('diag', d.message)),
    ];

    return () => {
      disposed = true;
      unsubscribe();
      handles.forEach((h) => void h.then((x) => x.remove()));
    };
  }, [enabled]);
}
