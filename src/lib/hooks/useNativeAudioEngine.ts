import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useAudioStore, dripInsertIndex } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { scrobbleSong, scrobbleAtThreshold } from '@/lib/services/navidrome';
import { NativeAudio, isNativeAudioAvailable, type NativeTrack, type NativeRemoteLike, type NativeSongRef, type NativeQueueCommand, type NativeTrackSource } from '@/lib/mobile/native-audio';
import { nativeLog, nativeProblem, isProblemDiagnostic, tagNativeSession } from '@/lib/mobile/native-telemetry';
import type { Song } from './useDualDeckAudio';
import type { Song as StoreSong } from '@/lib/types/song';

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
 *
 * Lock-screen Next / Back and Like (#577, #617) run natively too: native moves
 * through its copy of the queue (and the songs before the current one) and
 * reports trackChanged 'skip' / 'previous'; a Like arrives as `remoteLike` with
 * the song it was meant for, and is applied with the same code as the heart.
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
  /**
   * Lock-screen / headset next and previous, when native can't handle them
   * itself (nothing queued there, or remoteSkipsNative is false).
   */
  onRemoteNext: () => void;
  onRemotePrevious: () => void;
  /**
   * True when this phone is the player: lock-screen Next/Back then move natively.
   * False while a house speaker or another device plays (they go to onRemoteNext/Previous).
   */
  remoteSkipsNative?: boolean;
  /** The playing song's starred state, once known, so the lock-screen Like matches the heart. */
  currentLike?: { songId: string; liked: boolean };
  /**
   * Like / Unlike tapped on the lock screen, for the song that was playing then
   * (may not be the current one). Resolve once the server saved it: native keeps
   * the tap until then, and it is retried if this rejects.
   */
  onRemoteLike?: (song: { id: string; title: string; artist: string }, liked: boolean) => Promise<unknown> | void;
}

/**
 * How many upcoming songs native holds. JS is suspended while the phone is
 * locked, so this is how long a locked session can run without it (8 ran out
 * after ~30 min). Each entry is only metadata + a stream URL.
 */
export const NATIVE_QUEUE_LENGTH = 50;

/** How many songs before the current one native holds for a lock-screen Back. */
export const NATIVE_PREVIOUS_LENGTH = 20;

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
    // Lock-screen / Control Center art (#621); same route the web player uses.
    artworkUrl: song.albumId ? `${origin}/api/navidrome/rest/getCoverArt?id=${encodeURIComponent(song.albumId)}&size=600` : undefined,
  };
}

/** Where a queued song came from, as native's Up next shows it. */
export function trackSource(
  id: string,
  st: {
    userQueuedSongIds?: Record<string, string>;
    aiQueuedSongIds?: Set<string>;
    aiDripSongIds?: Set<string>;
    autoplayQueuedSongIds?: Set<string>;
    isRadioSession?: boolean;
  },
): NativeTrackSource | undefined {
  const user = st.userQueuedSongIds?.[id];
  if (user === 'next') return 'next';
  if (user === 'end') return 'queue';
  if (st.aiDripSongIds?.has(id)) return 'drip';
  if (st.aiQueuedSongIds?.has(id)) return 'ai';
  if (st.autoplayQueuedSongIds?.has(id)) return 'autoplay';
  if (st.isRadioSession) return 'radio';
  return undefined;
}

/** A queue edit from a native screen; positions count from the song after the current one. */
export function applyQueueCommand(c: NativeQueueCommand) {
  const st = useAudioStore.getState();
  // Find the song by position when it matches, else by id after the current song.
  const indexOf = (songId: string | undefined, position: number | undefined) => {
    const at = position != null ? st.currentSongIndex + 1 + position : -1;
    if (songId && st.playlist[at]?.id === songId) return at;
    return st.playlist.findIndex((x, i) => i > st.currentSongIndex && x.id === songId);
  };
  nativeLog('info', 'native queue edit', { op: c.op, songId: c.songId, count: c.songs?.length });
  switch (c.op) {
    case 'next':
      if (c.songs?.length) st.addToQueueNext(songsFromNative(c.songs));
      break;
    case 'end':
      if (c.songs?.length) st.addToQueueEnd(songsFromNative(c.songs));
      break;
    case 'remove': {
      const i = indexOf(c.songId, c.position);
      if (i > st.currentSongIndex) st.removeFromQueue(i);
      break;
    }
    case 'move': {
      const from = indexOf(c.songId, c.from);
      const to = st.currentSongIndex + 1 + (c.to ?? 0);
      if (from > st.currentSongIndex && to < st.playlist.length) st.reorderQueue(from, to);
      break;
    }
    case 'clear':
      st.clearQueue();
      break;
    case 'ai': {
      // Native's AI DJ topped up the queue (the web app couldn't: locked phone).
      const have = new Set(st.playlist.map((x) => x.id));
      const add = songsFromNative((c.songs ?? []).filter((x) => !have.has(x.id)));
      if (add.length) {
        useAudioStore.setState({
          playlist: [...st.playlist, ...add],
          aiQueuedSongIds: new Set([...st.aiQueuedSongIds, ...add.map((x) => x.id)]),
        });
      }
      break;
    }
    case 'drip': {
      // Native's AI DJ dripped a pick in (locked phone): same place, after the song before it.
      const have = new Set(st.playlist.map((x) => x.id));
      const add = songsFromNative((c.songs ?? []).filter((x) => !have.has(x.id)));
      if (!add.length) break;
      const afterAt = c.after ? st.playlist.findIndex((x, i) => i >= st.currentSongIndex && x.id === c.after) : -1;
      const at = afterAt >= 0 ? afterAt + 1 : dripInsertIndex(st.playlist, st.currentSongIndex, st.userQueuedSongIds ?? {});
      const playlist = [...st.playlist];
      playlist.splice(at, 0, ...add);
      const ids = add.map((x) => x.id);
      useAudioStore.setState({
        playlist,
        aiQueuedSongIds: new Set([...st.aiQueuedSongIds, ...ids]),
        aiDripSongIds: new Set([...(st.aiDripSongIds ?? []), ...ids]),
        songsPlayedSinceLastRec: 0,
      });
      break;
    }
    case 'shuffle': {
      if (c.on && c.original?.length) {
        // Native played the list already shuffled: keep its order, remember the one to go back to.
        const byId = new Map(st.playlist.map((x) => [x.id, x]));
        const original = c.original.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => !!x);
        useAudioStore.setState({ isShuffled: true, originalQueue: original });
      } else if (c.on != null && c.on !== st.isShuffled) {
        st.toggleShuffle();
      }
      break;
    }
    case 'repeat':
      if (c.mode === 'off' || c.mode === 'all' || c.mode === 'one') useAudioStore.setState({ repeatMode: c.mode });
      break;
    case 'aidj':
      // Saves to the account too, like the switch in the app.
      if (typeof c.on === 'boolean' && c.on !== st.aiDJEnabled) st.setAIDJEnabled(c.on);
      break;
    case 'jump': {
      // The store picks the song; the engine's normal path moves native there.
      const i = indexOf(c.songId, c.position);
      if (i > st.currentSongIndex) useAudioStore.setState({ currentSongIndex: i, isPlaying: true });
      break;
    }
  }
}

/** Songs a native screen sent (queueReplaced), in the store's shape. */
export function songsFromNative(refs: NativeSongRef[]): StoreSong[] {
  return refs.map((r) => ({
    id: r.id,
    url: `/api/navidrome/stream/${encodeURIComponent(r.id)}`,
    title: r.title,
    name: r.title,
    artist: r.artist,
    album: r.album,
    albumId: r.albumId ?? '',
    duration: r.durationSec ?? 0,
    track: 0,
  }));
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
 * The songs before the current one, nearest first: where Back goes. Wraps
 * around to the end only on repeat-all: with repeat off, Back on the first song
 * must not land on the last one (whose Up next is empty).
 */
export function previousForNative(
  playlist: Song[],
  currentIndex: number,
  max = NATIVE_PREVIOUS_LENGTH,
  repeatMode: 'off' | 'all' | 'one' = 'off',
): Song[] {
  const n = playlist.length;
  if (currentIndex < 0 || currentIndex >= n || n < 2) return [];
  if (repeatMode !== 'all') return playlist.slice(Math.max(0, currentIndex - max), currentIndex).reverse();
  const out: Song[] = [];
  for (let k = 1; k <= max; k++) out.push(playlist[(((currentIndex - k) % n) + n) % n]);
  return out;
}

/** Library starred state for these songs (the heart's own source). */
async function fetchLikedIds(ids: string[]): Promise<Set<string>> {
  const res = await fetch(`/api/recommendations/feedback?songIds=${encodeURIComponent(ids.join(','))}`, { credentials: 'include' });
  if (!res.ok) throw new Error(`feedback lookup failed (${res.status})`);
  const data = (await res.json()) as { liked?: string[] };
  return new Set(data.liked ?? []);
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
  /** Starred state by song id, for the lock-screen Like of queued songs (#617). */
  const likedRef = useRef(new Map<string, boolean>());
  /** Set while the engine effect is running: re-push the queue / liked state from other effects. */
  const pushQueueRef = useRef<(() => void) | null>(null);
  const sendCurrentLikeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let ready = false;
    /** True while replaying a native transition into the store (sync once at the end). */
    let catchingUp = false;
    /**
     * The song whose saved position (store currentTime) may be resumed: the one the
     * store held when the engine started (page reload, handoff). Any other song, e.g.
     * one picked or skipped to while paused, starts from 0, because the store's
     * currentTime still holds the previous song's position until it plays.
     */
    let resumableId: string | null =
      (useAudioStore.getState().playlist[useAudioStore.getState().currentSongIndex] as Song | undefined)?.id ?? null;

    const resetPerSong = (song: Song) => {
      const o = optsRef.current;
      o.currentSongIdRef.current = song.id;
      o.hasScrobbledRef.current = false;
      o.scrobbleThresholdReachedRef.current = false;
      o.playbackSnapshotRef.current = { currentTime: 0, duration: song.duration || 0, songId: song.id };
    };

    /** toNativeTrack plus the starred state, when known. */
    const nativeTrack = (song: Song): NativeTrack => {
      const t: NativeTrack = toNativeTrack(song);
      const liked = likedRef.current.get(song.id);
      if (liked !== undefined) t.liked = liked;
      const source = trackSource(song.id, useAudioStore.getState() as Parameters<typeof trackSource>[1]);
      if (source) t.source = source;
      return t;
    };

    /**
     * Look up the starred state of songs native holds but we don't know yet, then
     * re-push. A like changed elsewhere bumps the generation: answers to older
     * lookups are dropped so they can't put back what the change replaced.
     */
    let likeGeneration = 0;
    /** Song id → generation of its lookup in flight. */
    const likeLookups = new Map<string, number>();
    const lookUpLiked = (ids: string[]) => {
      const gen = likeGeneration;
      const want = [...new Set(ids)].filter((id) => !likedRef.current.has(id) && likeLookups.get(id) !== gen);
      if (want.length === 0) return;
      want.forEach((id) => likeLookups.set(id, gen));
      fetchLikedIds(want)
        .then((liked) => {
          if (disposed || gen !== likeGeneration) return;
          want.forEach((id) => { if (!likedRef.current.has(id)) likedRef.current.set(id, liked.has(id)); });
          pushQueue();
        })
        .catch((e) => nativeLog('warn', 'liked lookup failed', { count: want.length, error: String(e) }))
        .finally(() => want.forEach((id) => { if (likeLookups.get(id) === gen) likeLookups.delete(id); }));
    };

    const pushQueue = () => {
      if (!ready) return;
      const s = useAudioStore.getState();
      const current = s.playlist[s.currentSongIndex] as Song | undefined;
      // Nothing to say yet: the store hasn't restored a queue. Sending it would empty a
      // queue native already holds (a page reload while native plays) (#620). A queue
      // the user clears later still goes out: that push follows a non-empty one.
      if (!current && s.playlist.length === 0 && lastQueueKeyRef.current === '') return;
      const tracks = upcomingForNative(s.playlist as Song[], s.currentSongIndex, s.repeatMode).map(nativeTrack);
      // Repeat-all of a one-song playlist is that song on repeat: native gets no
      // upcoming tracks for it, so without 'one' a locked session would stop at its end.
      const repeatMode = s.repeatMode === 'all' && s.playlist.length === 1 ? 'one' : s.repeatMode;
      const previous = previousForNative(s.playlist as Song[], s.currentSongIndex, undefined, s.repeatMode).map(nativeTrack);
      // Native skips only from the song the store plays: after a song is picked
      // while paused, native still holds the old one until play is pressed.
      const nativeHasCurrent = !!current && loadedIdRef.current === current.id;
      const remoteSkips = optsRef.current.remoteSkipsNative !== false && nativeHasCurrent ? 'native' : 'js';
      // Another device is the player: native screens say so and offer Play here.
      const rd = s.remoteDevice?.isPlaying ? s.remoteDevice : null;
      const remoteDevice = rd ? rd.deviceName || 'another device' : null;
      const remoteSong = rd?.songName ? [rd.songName, rd.artist].filter(Boolean).join(' · ') : null;
      const rec = usePreferencesStore.getState().preferences?.recommendationSettings;
      const aiDJTopUpAt = rec?.aiDJQueueThreshold ?? 2;
      const aiDJBatch = rec?.aiDJBatchSize ?? 3;
      const aiDJDripEvery = rec?.aiDJDripInterval ?? 3;
      const key = JSON.stringify([
        current?.id ?? null, s.crossfadeDuration, repeatMode, remoteSkips, s.isShuffled, s.aiDJEnabled, aiDJTopUpAt, aiDJBatch, aiDJDripEvery, remoteDevice, remoteSong,
        tracks.map((t) => [t.id, t.liked, t.source]), previous.map((t) => [t.id, t.liked]),
      ]);
      topUpAIDJ();
      lookUpLiked([...tracks, ...previous].map((t) => t.id));
      if (key === lastQueueKeyRef.current) return;
      lastQueueKeyRef.current = key;
      void NativeAudio.setQueue({
        tracks,
        previous,
        currentSongId: current?.id ?? null,
        // Shown paused on the native screens while native has nothing loaded (app
        // relaunched); Play there starts it from here (#620).
        current: current ? nativeTrack(current) : null,
        currentAtSec: s.currentTime,
        crossfadeSec: s.crossfadeDuration,
        repeatMode,
        shuffle: s.isShuffled,
        aiDJ: s.aiDJEnabled,
        aiDJTopUpAt,
        aiDJBatch,
        aiDJDripEvery,
        remoteDevice,
        remoteSong,
        remoteSkips,
      })
        .then(() => nativeLog('info', 'queue', { current: current?.id, next: tracks.length, first: tracks[0]?.id, back: previous.length, crossfadeSec: s.crossfadeDuration, repeat: repeatMode, remoteSkips, aiDJ: s.aiDJEnabled, ai: tracks.filter((t) => t.source === 'ai' || t.source === 'drip').length }))
        .catch((e) => nativeProblem('setQueue failed', { current: current?.id }, e));
    };
    pushQueueRef.current = () => pushQueue();

    /** Tell native the playing song's starred state (from PlayerBar's heart). */
    const sendCurrentLike = () => {
      const like = optsRef.current.currentLike;
      if (!ready || !like) return;
      likedRef.current.set(like.songId, like.liked);
      void NativeAudio.setNowPlayingLiked(like).catch((e) => nativeProblem('setNowPlayingLiked failed', { songId: like.songId }, e));
      pushQueue();
    };
    sendCurrentLikeRef.current = sendCurrentLike;

    /** Lock-screen like seqs taken (saving, saved or superseded), so a tap delivered twice is used once. */
    const likeSeqsTaken = new Set<number>();
    /** Newest tap taken per song: only that one is saved (like then unlike = unlike). */
    const newestLikeSeq = new Map<string, number>();
    /** Saves per song run one after another, so the server gets them in tap order. */
    const likeChains = new Map<string, Promise<void>>();

    const ackLikes = (seqs: number[]) => {
      void NativeAudio.ackRemoteLikes({ seqs }).catch((e) => nativeProblem('ackRemoteLikes failed', { seqs: seqs.join(',') }, e));
    };

    /** A Like tapped on the lock screen: star the song it was meant for, then ack it once saved. */
    const applyRemoteLike = (l: NativeRemoteLike) => {
      if (likeSeqsTaken.has(l.seq)) return;
      likeSeqsTaken.add(l.seq);
      if (l.seq < (newestLikeSeq.get(l.songId) ?? 0)) {
        ackLikes([l.seq]); // a newer tap for this song was already taken
        return;
      }
      newestLikeSeq.set(l.songId, l.seq);
      const before = likedRef.current.get(l.songId);
      likedRef.current.set(l.songId, l.liked);
      pushQueue();
      const song = (useAudioStore.getState().playlist as Song[]).find((x) => x.id === l.songId);
      nativeLog('info', 'remote like', { songId: l.songId, liked: l.liked, seq: l.seq, inQueue: !!song });
      const run = (likeChains.get(l.songId) ?? Promise.resolve()).then(async () => {
        if (newestLikeSeq.get(l.songId) !== l.seq) {
          ackLikes([l.seq]); // superseded while waiting: only the final state is sent
          return;
        }
        await optsRef.current.onRemoteLike?.(
          { id: l.songId, title: song?.title || song?.name || l.title, artist: song?.artist || l.artist },
          l.liked,
        );
        ackLikes([l.seq]);
      }).catch((e) => {
        // Not saved: native keeps the tap, and the next sweep tries it again.
        likeSeqsTaken.delete(l.seq);
        if (newestLikeSeq.get(l.songId) === l.seq) {
          if (before === undefined) likedRef.current.delete(l.songId);
          else likedRef.current.set(l.songId, before);
          if (!disposed) pushQueue();
        }
        nativeProblem('remote like not saved', { songId: l.songId, seq: l.seq }, e);
      });
      likeChains.set(l.songId, run);
    };

    /** Apply the lock-screen likes native still holds (page reloaded, or an earlier save failed). */
    const sweepPendingLikes = () => {
      if (!ready) return;
      void NativeAudio.getState()
        .then((st) => {
          if (disposed) return;
          [...(st.pendingLikes ?? [])].sort((a, b) => a.seq - b.seq).forEach(applyRemoteLike);
        })
        .catch((e) => nativeProblem('getState failed', {}, e));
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
      void NativeAudio.play(nativeTrack(song)).then((r) => {
        // JS was asleep when Play was pressed and native started the song itself: leave it where it is.
        if (r?.alreadyPlaying && pendingSeekRef.current?.songId === song.id) pendingSeekRef.current = null;
      }).catch((e) => {
        nativeProblem('play failed', { songId: song.id }, e);
        optsRef.current.setIsLoading(false);
      });
      pushQueue(); // native now holds the store's song: it may handle lock-screen skips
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
          const resumeAt = loadedIdRef.current === null && song.id === resumableId && s.currentTime > 0.5 ? s.currentTime : 0;
          resumableId = null;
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

    /** A lock-screen Next, recorded like the Next button (handleNextSong in PlayerBar). */
    const recordSkip = (songId: string, playDuration: number, songDuration: number) => {
      const o = optsRef.current;
      const song = (useAudioStore.getState().playlist as Song[]).find((x) => x.id === songId);
      if (!song) return;
      const isCurrent = o.currentSongIdRef.current === songId;
      if (isCurrent && o.hasScrobbledRef.current) return;
      const threshold = usePreferencesStore.getState().preferences.playbackSettings.scrobbleThreshold ?? 50;
      const reached = (isCurrent && o.scrobbleThresholdReachedRef.current)
        || (songDuration > 0 && (playDuration / songDuration) * 100 >= threshold);
      if (reached) {
        scrobbleSong(songId, true)
          .then(() => {
            o.queryClient.invalidateQueries({ queryKey: ['most-played-songs'] });
            o.queryClient.invalidateQueries({ queryKey: ['top-artists'] });
          })
          .catch(console.error);
      }
      o.recordListeningHistory(song, songId, playDuration, songDuration, true);
    };

    void NativeAudio.prepare().then(() => {
      if (disposed) return;
      ready = true;
      tagNativeSession();
      nativeLog('info', 'prepared');
      sync();
      pushQueue();
      sendCurrentLike();
      // Likes tapped while this page wasn't listening (e.g. the web view reloaded).
      sweepPendingLikes();
    }).catch((e) => nativeProblem('prepare failed', {}, e));

    const unsubscribe = useAudioStore.subscribe((s, prev) => {
      const songChanged = s.playlist[s.currentSongIndex]?.id !== prev.playlist[prev.currentSongIndex]?.id;
      // Skipped or picked while paused: the store still holds the last song's position, and
      // native would show (and Play would start) the new song there. A position that came
      // with the song (another device, a handoff) differs from the old one and is kept.
      if (songChanged && !catchingUp && !s.isPlaying && s.currentTime > 0 && s.currentTime === prev.currentTime) {
        s.setCurrentTime(0);
      }
      if (songChanged || s.isPlaying !== prev.isPlaying) sync();
      if (songChanged || s.playlist !== prev.playlist || s.currentSongIndex !== prev.currentSongIndex
          || s.crossfadeDuration !== prev.crossfadeDuration || s.repeatMode !== prev.repeatMode
          || s.isShuffled !== prev.isShuffled || s.remoteDevice !== prev.remoteDevice
          || s.aiDJEnabled !== prev.aiDJEnabled) {
        pushQueue();
      }
    });
    // The AI DJ's settings go out with the queue: a change must reach native before a lock.
    const unsubscribePrefs = usePreferencesStore.subscribe((p, prev) => {
      if (p.preferences?.recommendationSettings !== prev.preferences?.recommendationSettings) pushQueue();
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
        } else if (e.reason === 'skip') {
          recordSkip(e.previousSongId, e.previousPositionSec, e.previousDurationSec);
        } else if (e.reason !== 'previous') {
          // Back (within a song's first seconds) records nothing, like the Back button.
          recordPlay(e.previousSongId, e.previousPositionSec, e.previousDurationSec);
        }
        // Sleep timer: native moved to the next song and paused there; it must stay paused.
        const userMove = e.reason === 'skip' || e.reason === 'previous' || e.reason === 'sleep';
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
        if (!userMove) wantsRef.current = true; // a lock-screen skip keeps native's play/pause as it was
        o.hasScrobbledRef.current = true;
        if (s.playlist[s.currentSongIndex]?.id !== e.songId) {
          catchingUp = true;
          try {
            const st = useAudioStore.getState();
            const wasPlaying = st.isPlaying;
            // Native counted this song for its own drip (locked phone): undo nextSong's count.
            if (e.nativeDrips && st.aiDJEnabled && e.reason !== 'previous') {
              useAudioStore.setState({ songsPlayedSinceLastRec: (st.songsPlayedSinceLastRec ?? 0) - 1 });
            }
            if (e.reason === 'previous') st.previousSong();
            else st.nextSong(e.reason === 'skip'); // a skip bypasses repeat-one, like the Next button
            // nextSong starts playback when repeat-all wraps; a native skip made while paused stays paused.
            if (userMove && useAudioStore.getState().isPlaying !== wasPlaying) useAudioStore.getState().setIsPlaying(wasPlaying);
            if (e.reason === 'sleep') { wantsRef.current = false; useAudioStore.getState().setIsPlaying(false); }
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
            if (c.cued) {
              // Native only showed the store's song (relaunch, or following another device):
              // load it, from where the store is, even if JS thinks native still holds it.
              const song = s.playlist[s.currentSongIndex] as Song | undefined;
              nativeLog('info', 'play cued song', { songId: song?.id, atSec: Math.round(s.currentTime) });
              loadedIdRef.current = null;
              resumableId = song?.id ?? null;
              if (s.isPlaying) { sync(); break; }
            }
            wantsRef.current = true; // native already resumed
            if (!s.isPlaying) s.setIsPlaying(true);
            break;
          case 'pause':
            wantsRef.current = false; // native already paused
            if (s.isPlaying) { s.markUserPause(); s.setIsPlaying(false); }
            break;
          case 'next':
            // Last song, repeat off: keep playing (#623). The store's "stop at the end"
            // would stop the music and leave native on a song the store moved off.
            if (s.repeatMode === 'off' && s.currentSongIndex >= s.playlist.length - 1) {
              nativeLog('info', 'remote next at end of queue: ignored', { songId: s.playlist[s.currentSongIndex]?.id });
              topUpAIDJ();
              break;
            }
            o.onRemoteNext();
            break;
          case 'previous':
            o.onRemotePrevious();
            break;
          case 'seek':
            if (c.positionSec != null) s.setCurrentTime(c.positionSec);
            break;
          case 'takeover': {
            // Play here on a native screen while another device plays: the same takeover
            // as the web play button (the newer play wins and the other device pauses),
            // starting the other device's song where it was.
            const song = s.playlist[s.currentSongIndex] as Song | undefined;
            nativeLog('info', 'take over playback', { from: s.remoteDevice?.deviceName ?? undefined, songId: song?.id, atSec: Math.round(s.currentTime) });
            if (!song) break;
            loadedIdRef.current = null;
            resumableId = song.id;
            if (s.isPlaying) { sync(); break; }
            s.setIsPlaying(true); // as the web play button does with native audio
            break;
          }
        }
      }),

      NativeAudio.addListener('remoteLike', (l) => applyRemoteLike(l)),

      // A native screen started a list and native is already playing it: follow it
      // (player bar, queue, AI DJ, scrobbles) without asking native to start it again.
      NativeAudio.addListener('queueReplaced', (r) => {
        const songs = songsFromNative(r.songs);
        const first = songs[r.index];
        if (!first) return;
        nativeLog('info', 'native queue adopted', { songId: first.id, count: songs.length, index: r.index });
        loadedIdRef.current = first.id;
        wantsRef.current = true;
        catchingUp = true;
        try {
          // Picked on this phone: it is the player now. playSong refuses while another
          // device plays, which left the store on that device's song.
          if (useAudioStore.getState().remoteDevice) useAudioStore.setState({ remoteDevice: null });
          const st = useAudioStore.getState();
          st.playSong(first.id, songs);
          // Native plays it in the order sent: shuffle is off until native says otherwise
          // (a shuffled play is followed by a `shuffle` command with the original order).
          useAudioStore.setState({ isShuffled: false, originalQueue: [] });
          const now = useAudioStore.getState();
          now.syncIndexToActiveSong(first.id);
          if (!now.isPlaying) now.setIsPlaying(true);
          now.setCurrentTime(0);
          resetPerSong(first as unknown as Song);
        } finally {
          catchingUp = false;
        }
      }),

      // Play next / Add to queue / Up next edits made on a native screen. Native already
      // applied them; the store gets the same edit (so the AI DJ knows what you queued)
      // and its next setQueue matches native's.
      NativeAudio.addListener('queueCommand', (c) => applyQueueCommand(c)),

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

    // A like changed somewhere else (another device): look the queued songs up again.
    const onFeedbackUpdate = () => {
      likeGeneration++;
      likedRef.current.clear();
      pushQueue();
    };
    window.addEventListener('playback-feedback-update', onFeedbackUpdate);
    // Retry lock-screen likes that couldn't be saved (e.g. no signal on unlock).
    const onOnline = () => sweepPendingLikes();
    const onVisible = () => { if (document.visibilityState === 'visible') sweepPendingLikes(); };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);

    const removeTripwire = watchWebAudio();
    // Last chance before iOS suspends JS (lock / background): top up AI DJ.
    const onHidden = () => { if (document.visibilityState === 'hidden') topUpAIDJ(); };
    document.addEventListener('visibilitychange', onHidden);

    return () => {
      disposed = true;
      pushQueueRef.current = null;
      sendCurrentLikeRef.current = null;
      window.removeEventListener('playback-feedback-update', onFeedbackUpdate);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      removeTripwire();
      document.removeEventListener('visibilitychange', onHidden);
      unsubscribe();
      unsubscribePrefs();
      handles.forEach((h) => void h.then((x) => x.remove()));
    };
  }, [enabled]);

  // Speaker / another device took over or gave back playback: tell native who handles Next/Back.
  const { remoteSkipsNative } = opts;
  useEffect(() => {
    if (enabled) pushQueueRef.current?.();
  }, [enabled, remoteSkipsNative]);

  // The heart's state for the playing song → the lock-screen Like.
  const likeSongId = opts.currentLike?.songId;
  const likeValue = opts.currentLike?.liked;
  useEffect(() => {
    if (enabled && likeSongId) sendCurrentLikeRef.current?.();
  }, [enabled, likeSongId, likeValue]);
}
