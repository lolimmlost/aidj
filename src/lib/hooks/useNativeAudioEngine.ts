import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useAudioStore, dripInsertIndex, goesOnWithAIDJ, RADIO_RESET } from '@/lib/stores/audio';
import { songSource, withSources } from '@/lib/player/song-source';
import { historyLabels, songLabel } from '@/lib/utils/queue-history';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { syncPlayerPreferences } from '@/components/layout/PlayerPreferencesSync';
import { scrobbleSong, scrobbleAtThreshold } from '@/lib/services/navidrome';
import { NativeAudio, isNativeAudioAvailable, type NativeTrack, type NativeRemoteLike, type NativeSongRef, type NativeQueueCommand, type NativeTrackSource, type NativeList, type NativeRemoteCommand } from '@/lib/mobile/native-audio';
import { nativeLog, nativeProblem, isProblemDiagnostic, tagNativeSession } from '@/lib/mobile/native-telemetry';
import { followedPosition } from '@/lib/services/playback-handoff';
import { deviceTime, serverIso, stampAfter } from '@/lib/utils/server-clock';
import { announcePlayback, placePicked } from './usePlaybackSync';
import { useSpeakerOutput } from '@/lib/stores/speaker-output';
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
type StoreState = ReturnType<typeof useAudioStore.getState>;
type NativeState = Awaited<ReturnType<typeof NativeAudio.getState>>;
/** How native has its song, for the store to follow. `positionAt`: when it was there (left out: now). */
interface Playing { playing: boolean; positionSec: number; startedAt: string; positionAt?: string }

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
export const NATIVE_QUEUE_LENGTH = 200;

/** Repeat-all fills native's queue with whole laps up to this many songs. */
const NATIVE_REPEAT_FILL = 50;

/** How many songs before the current one native holds for a lock-screen Back. */
export const NATIVE_PREVIOUS_LENGTH = 20;

/** With AI DJ on, keep at least this many songs queued while JS can still run. */
export const NATIVE_AI_DJ_MIN_AHEAD = 8;

/** A page that has just loaded waits this long for the server's queue before it takes native's own list. */
export const SERVER_QUEUE_WAIT_MS = 15_000;

/** Queue edits native has already made to its own list. The others only the store can do. */
const NATIVE_DID = new Set<NativeQueueCommand['op']>(['next', 'end', 'remove', 'move', 'clear', 'ai', 'drip', 'repeat']);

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
    genre: song.genre || undefined,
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
  return songSource(id, st) ?? (st.isRadioSession ? 'radio' : undefined);
}

/** Shown on the native screens. A build without it just doesn't show it. */
const tellNative = (text: string) => void NativeAudio.notice({ text }).catch(() => {});

/**
 * Next was pressed in the page, before it starts another song. True: native records the play of
 * this one. False: it isn't playing it, or the app is from before it did that.
 */
export const nativeRecordsSkip = (songId: string): Promise<boolean> =>
  NativeAudio.songSkipped({ songId }).then((r) => r.counted, () => false);

/** More like this for the song playing, asked for on a native screen: say there what came of it. */
async function moreLikeThis() {
  const st = useAudioStore.getState();
  const song = st.playlist[st.currentSongIndex];
  if (!song) return tellNative('Play a song first');
  if (st.aiDJIsLoading) return tellNative('The AI DJ is busy adding songs. Try again in a moment.');
  const had = new Set(st.playlist.map((x) => x.id));
  await st.nudgeMoreLikeThis();
  const now = useAudioStore.getState();
  if (!now.playlist.some((x) => x.id === song.id)) return tellNative('Nothing added: you started something else');
  const added = now.playlist.filter((x) => !had.has(x.id) && now.aiQueuedSongIds.has(x.id)).length;
  nativeLog('info', 'more like this', { songId: song.id, added, error: now.aiDJError ?? undefined });
  tellNative(added > 0
    ? `Added ${added} ${added === 1 ? 'song' : 'songs'} like ${songLabel(song)}`
    : now.aiDJError ? `Couldn't find more like ${songLabel(song)}` : `No new songs like ${songLabel(song)}`);
}

/**
 * A queue edit from a native screen; positions count from the song after the current one.
 * False when it couldn't be done here: native already shows it, so it needs the queue again.
 */
export function applyQueueCommand(c: NativeQueueCommand): boolean {
  const st = useAudioStore.getState();
  // Find the song by position when it matches, else by id after the current song.
  const indexOf = (songId: string | undefined, position: number | undefined) => {
    const at = position != null ? st.currentSongIndex + 1 + position : -1;
    if (songId && st.playlist[at]?.id === songId) return at;
    const next = st.playlist.findIndex((x, i) => i > st.currentSongIndex && x.id === songId);
    // Repeat all: Up next goes round, so the song may sit before the current one.
    return next < 0 && st.repeatMode === 'all' ? st.playlist.findIndex((x) => x.id === songId) : next;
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
      if (i < 0 || i === st.currentSongIndex) return false;
      st.removeFromQueue(i);
      break;
    }
    case 'move': {
      const from = indexOf(c.songId, c.from);
      const to = st.currentSongIndex + 1 + (c.to ?? 0);
      if (from <= st.currentSongIndex || to >= st.playlist.length) return false;
      st.reorderQueue(from, to);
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
        // Same place as native: after the last song it held, not the end of a longer queue.
        const afterAt = c.after ? st.playlist.findIndex((x, i) => i >= st.currentSongIndex && x.id === c.after) : -1;
        const at = afterAt >= 0 ? afterAt + 1 : st.playlist.length;
        useAudioStore.setState({
          playlist: [...st.playlist.slice(0, at), ...add, ...st.playlist.slice(at)],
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
    case 'settings':
      // The native Settings page saved them to the account. Without this the next queue would
      // bring native the old ones.
      void syncPlayerPreferences();
      break;
    case 'jump': {
      // The store picks the song; the engine's normal path moves native there.
      const i = indexOf(c.songId, c.position);
      if (i < 0) return false;
      if (i === st.currentSongIndex) { // the song playing, a lap ahead on repeat-all: start it over
        st.setCurrentTime(0);
        void NativeAudio.seek({ positionSec: 0 });
        if (!st.isPlaying) useAudioStore.setState({ isPlaying: true }); // from the start, also when another device plays it
        break;
      }
      useAudioStore.setState({ currentSongIndex: i, isPlaying: true });
      break;
    }
    case 'undo':
    case 'redo': {
      const label = c.op === 'undo' ? st.undoQueueEdit() : st.redoQueueEdit();
      tellNative(label ? `${c.op === 'undo' ? 'Undid' : 'Redid'} ${label}` : `Nothing to ${c.op}`);
      break;
    }
    case 'more':
      void moreLikeThis().catch((e) => {
        nativeLog('warn', 'more like this failed', { error: String(e) });
        tellNative("Couldn't find similar songs");
      });
      break;
    case 'list': {
      // From the song playing to the end; on repeat-all it goes round, as Up next does.
      const from = Math.max(0, st.currentSongIndex);
      const songs = [...st.playlist.slice(from), ...(st.repeatMode === 'all' ? st.playlist.slice(0, from) : [])];
      void NativeAudio.queueSongs({
        songs: songs.map((x) => ({
          id: x.id, title: x.title || x.name || 'Unknown', artist: x.artist || '',
          ...(x.album ? { album: x.album } : {}), ...(x.albumId ? { albumId: x.albumId } : {}),
          ...(x.duration ? { durationSec: x.duration } : {}),
        })),
      }).catch((e) => nativeProblem('queueSongs failed', { count: songs.length }, e));
      break;
    }
  }
  return true;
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
 * The store's queue, but around the song playing as native has it: native went on without
 * the page (AI DJ picks, edits on its screens). What native doesn't hold stays the store's.
 */
export function withNativeQueue(playlist: StoreSong[], at: number, list: NativeList): { playlist: StoreSong[]; index: number } {
  const same = { playlist, index: at };
  if (list.repeat === 'all') return same; // native's goes round several times
  const known = new Map(playlist.map((x) => [x.id, x]));
  const native = songsFromNative(list.songs).map((x) => known.get(x.id) ?? x);
  const from = list.index === 0 ? at : playlist.findIndex((x) => x.id === native[0]?.id);
  const head = from >= 0 && from <= at
    ? [...playlist.slice(0, from), ...native.slice(0, list.index)]
    : playlist.slice(0, at);
  // Native gets only the next songs of a long queue: the rest follow the last one it has.
  const last = native.at(-1)?.id;
  const to = playlist.findIndex((x, i) => i >= at && x.id === last);
  const tail = !list.moreAhead ? [] : to >= 0 ? playlist.slice(to + 1) : playlist.slice(-list.moreAhead);
  const next = [...head, ...native.slice(list.index), ...tail];
  if (next.length === playlist.length && next.every((x, i) => x.id === playlist[i].id)) return same;
  return { playlist: next, index: head.length };
}

/**
 * The AI DJ's picks from while the page slept, put into the store's list: each behind the song it followed there.
 * They are no edit of yours, so they don't make the phone's list newer than one you changed on another device.
 */
export function withPicks(playlist: StoreSong[], songs: NativeList['songs']): StoreSong[] {
  const have = new Set(playlist.map((x) => x.id));
  let out = playlist;
  songs.forEach((x, i) => {
    if ((x.source !== 'ai' && x.source !== 'drip') || i === 0 || have.has(x.id)) return;
    const at = out.findIndex((y) => y.id === songs[i - 1].id);
    if (at < 0) return;
    out = [...out.slice(0, at + 1), ...songsFromNative([x]), ...out.slice(at + 1)];
    have.add(x.id);
  });
  return out;
}

/** Native's repeat-all queue goes round several times, for a locked phone: once around it. */
export function oneLap({ songs, index }: Pick<NativeList, 'songs' | 'index'>): Pick<NativeList, 'songs' | 'index'> {
  const current = songs[index];
  if (!current) return { songs, index };
  const ahead = songs.slice(index + 1);
  const end = ahead.findIndex((x) => x.id === current.id);
  const lap = end < 0 ? ahead : ahead.slice(0, end);
  const seen = new Set([current, ...lap].map((x) => x.id));
  const before = songs.slice(0, index).filter((x) => !seen.has(x.id) && !!seen.add(x.id));
  return { songs: [...before, current, ...lap], index: before.length };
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
  const fill = Math.min(max, Math.max(NATIVE_REPEAT_FILL, playlist.length - 1));
  for (let i = 1; out.length < fill; i++) out.push(playlist[(currentIndex + i) % playlist.length]);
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
  if (ids.length > 50) { // the ids go in the address: keep each one short
    const rest = fetchLikedIds(ids.slice(50));
    const [a, b] = await Promise.all([fetchLikedIds(ids.slice(0, 50)), rest]);
    return new Set([...a, ...b]);
  }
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
     * A page that has just loaded can find native with a song already: it went on while the
     * page reloaded, or was started on a native screen before the page was there. The store
     * follows native then, as soon as it can (`settle`). While `holding`, the engine sends
     * native nothing: the store's "paused" would stop the music at the next song, and its
     * queue would replace the one playing.
     */
    let holding = false;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let asks = 0;
    /** Songs that ended while holding, to record once the store has them. */
    const heard: Array<() => void> = [];
    /** The server's queue isn't coming: native's own list will do. */
    let late = false;
    /** Presses only the store can act on: they wait until it follows native. `must`: or until it can't. */
    const waiting: Array<{ run: () => void; must: boolean }> = [];
    const release = () => { holding = false; clearTimeout(holdTimer); };
    const recordHeard = () => heard.splice(0).forEach((record) => record());
    const runWaiting = () => waiting.splice(0).forEach((w) => w.run());

    /** The store goes its own way: on as usual. */
    const letGo = () => {
      release();
      sync();
      pushQueue();
      recordHeard();
      runWaiting();
    };

    /** Point the store at what native has loaded, without native starting it again. */
    const follow = (playlist: StoreSong[], index: number, { playing, positionSec, startedAt, positionAt }: Playing, more: Partial<StoreState>) => {
      const s = useAudioStore.getState();
      const song = playlist[index];
      const moved = playlist !== s.playlist || index !== s.currentSongIndex;
      const now = serverIso();
      nativeLog('info', 'following native', { songId: song.id, count: playlist.length, index, playing, moved, atSec: Math.round(positionSec) });
      release();
      loadedIdRef.current = song.id;
      wantsRef.current = playing;
      lastQueueKeyRef.current = ''; // native needs the queue again, even an identical one
      const apply = () => {
        catchingUp = true;
        try {
          useAudioStore.setState({
            ...more,
            playlist,
            currentSongIndex: index,
            isPlaying: playing,
            currentTime: positionSec,
            // Paused, its place is from when it stopped: it must not look newer than another device's.
            positionUpdatedAt: playing || moved ? now : positionAt ?? now,
            // Newer than the server's queue, which may still be on its way.
            ...(moved ? { queueUpdatedAt: now } : {}),
            // This phone is the player now. If another device plays too, the newer play wins.
            ...(playing ? { remoteDevice: null, playStateUpdatedAt: startedAt } : {}),
          });
          const after = useAudioStore.getState();
          after.setCurrentTime(positionSec);
          after.setDuration(song.duration || 0);
          resetPerSong(song as unknown as Song);
        } finally {
          catchingUp = false;
        }
      };
      if (moved || playing) announcePlayback(apply, { ask: !!s.remoteDevice?.isPlaying });
      else apply();
      pushQueue();
      recordHeard();
      runWaiting();
    };

    /** Native has a list the store doesn't: it becomes the queue, in the order native has it. */
    const followList = (list: Omit<NativeList, 'playing'>, state: Playing) => {
      const { songs, index } = list.repeat === 'all' ? oneLap(list) : list;
      const playlist = songsFromNative(songs);
      if (!playlist[index]) return;
      const byId = new Map(playlist.map((x) => [x.id, x]));
      const original = (list.original ?? []).map((id) => byId.get(id)).filter((x): x is StoreSong => !!x);
      follow(playlist, index, state, {
        ...RADIO_RESET,
        ...withSources(songs, {}), // only its own: not those of the list before
        isShuffled: original.length > 0,
        originalQueue: original,
        ...(list.repeat ? { repeatMode: list.repeat } : {}),
      });
    };

    /** Holding: what does native have now, and can the store follow it yet? */
    const settle = async (known?: NativeState | null) => {
      const ask = ++asks;
      const st = known ?? await NativeAudio.getState({ withQueue: true, kept: true }).catch(() => null);
      if (disposed || !holding || ask !== asks) return; // asked again since: that answer decides
      if (st) followOrWait(st);
      if (!holding || waiting.length === 0) return;
      // Something was pressed and the store can't follow: no answer, or an old app with a song it doesn't have.
      if (waiting.some((w) => w.must)) letGo();
      else waiting.length = 0;
    };

    /** Native has a song, or has just started one: the store follows, as soon as it can. */
    const hold = (known?: NativeState) => {
      release();
      holding = true;
      late = false;
      holdTimer = setTimeout(() => { late = true; void settle(); }, SERVER_QUEUE_WAIT_MS);
      void settle(known);
    };

    /** Follow native, or go on without it, unless it is too early to tell. */
    const followOrWait = (st: NativeState) => {
      // Something only the store can do is waiting: it has to follow now.
      const force = waiting.length > 0;
      const s = useAudioStore.getState();
      const list = st.queue;
      // The queue ran out with no page to say what's next: that isn't playing any more.
      const ended = st.playerState === 'ended';
      if (ended && st.isPlaying) void NativeAudio.pause();
      const playing = !ended && (list?.playing ?? st.isPlaying);
      const same = s.playlist[s.currentSongIndex]?.id === st.songId;
      const state: Playing = {
        playing,
        positionSec: st.positionSec ?? 0,
        // Another device may play too: say when this one started, not when the page heard of it.
        startedAt: !list?.unknown && !s.remoteDevice?.isPlaying ? stampAfter(s.remoteDevice?.playStateUpdatedAt)
          : list?.playingSince ? serverIso(list.playingSince) : '',
      };
      // Something was started in the page: that wins.
      if (!st.songId || (s.isPlaying && !(playing && same))) return letGo();
      if (list?.unknown) {
        // Paused, it can wait: taking it would put it on another device that is playing.
        if (playing || force) followList(list, state);
        return;
      }
      // The server has this queue, with what native doesn't hold (a long list's start, the order shuffle goes back
      // to), or a newer one. Wait until it's back, however long that takes: native plays on by itself. Only for an
      // app that needs the page for that (up to rev50) its own list has to do after a while.
      if (!s.queueUpdatedAt && s.playlist.length === 0 && !force && !(late && playing && !list?.listAt)) return;
      const isNewer = (ms?: number) => !!ms && serverIso(ms) > (s.queueUpdatedAt ?? '');
      // The list has its own time: the phone going on to its next song, or a pause, doesn't undo what
      // another device has done to the list since.
      const newer = isNewer(list?.listAt ?? list?.changedAt);
      const playlist = list ? withPicks(s.playlist, list.songs) : s.playlist;
      const at = same ? playlist.indexOf(s.playlist[s.currentSongIndex]) : playlist.findIndex((x) => x.id === st.songId);
      const songIsNewer = at >= 0 && isNewer(list?.changedAt);
      // Paused here, and played on elsewhere or changed in the page since: the store is right.
      if (!playing && (s.remoteDevice?.isPlaying || (!newer && !same && !songIsNewer))) return letGo();
      if (!playing) {
        state.positionAt = list?.changedAt ? serverIso(list.changedAt) : undefined;
        // Paused here, and the store's place for the song is newer: another device played it on.
        if (same && s.positionUpdatedAt > (state.positionAt ?? '')) {
          state.positionAt = s.positionUpdatedAt;
          if (Math.abs(s.currentTime - state.positionSec) > 2) {
            nativeLog('info', 'moving native to the newer place', { songId: st.songId, fromSec: Math.round(state.positionSec), atSec: Math.round(s.currentTime) });
            state.positionSec = s.currentTime;
            void NativeAudio.seek({ positionSec: s.currentTime });
          }
        }
      }
      if (at >= 0) {
        // Shuffled on a native screen without the page: that order is the one. A build that doesn't
        // say when (up to rev46, it leaves `shuffle` out) is believed.
        const shuffledThere = !!list?.original?.length && !s.isShuffled && (newer || list.shuffle === undefined);
        const q = list && (newer || shuffledThere) ? withNativeQueue(playlist, at, list) : { playlist, index: at };
        const byId = new Map(q.playlist.map((x) => [x.id, x]));
        const originalQueue = (list?.original ?? []).map((id) => byId.get(id)).filter((x): x is StoreSong => !!x);
        follow(q.playlist, q.index, state, list ? {
          ...withSources(list.songs, s),
          ...(list.repeat ? { repeatMode: list.repeat } : {}),
          ...(shuffledThere ? { isShuffled: true, originalQueue } : {}),
        } : {});
        // Switched off there, but only the store knows the order to go back to.
        if (newer && list?.shuffle === false && s.isShuffled) useAudioStore.getState().toggleShuffle();
      } else if (list) {
        followList(list, state);
      } else if (!playing) {
        letGo();
      } // else an older app, playing a song the store doesn't have: leave it alone
    };
    /** Do this once the store follows native, and have it do so now. */
    const onceFollowing = (run: () => void, must = false) => {
      waiting.push({ run, must });
      void settle();
    };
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
      if (!ready || holding) return;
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
      // Another device is the player: native screens say so and offer Play here. Not while this
      // phone plays: then it is the player, whatever the other one last said.
      const rd = !s.isPlaying && s.remoteDevice?.isPlaying ? s.remoteDevice : null;
      // Native moves that device's position on by itself. It only needs it again when it jumped:
      // when the song, as that device plays it, would have started at another time.
      const remoteStart = rd?.updatedAt && rd.currentPositionMs != null ? Math.round((rd.updatedAt - rd.currentPositionMs) / 3000) : null;
      const followed = followedPosition(rd, current); // null when it plays something else than we show
      const remoteDevice = rd ? rd.deviceName || 'another device' : null;
      const remoteSong = rd?.songName ? [rd.songName, rd.artist].filter(Boolean).join(' · ') : null;
      const rec = usePreferencesStore.getState().preferences?.recommendationSettings;
      const aiDJTopUpAt = rec?.aiDJQueueThreshold ?? 2;
      const aiDJBatch = rec?.aiDJBatchSize ?? 3;
      const aiDJDripEvery = rec?.aiDJDripInterval ?? 3;
      const aiDJ = s.aiDJEnabled && (rec?.aiEnabled ?? true); // native has no other way to know
      // Native holds only the next NATIVE_QUEUE_LENGTH songs: tell it how many more there are.
      const aheadAll = s.repeatMode === 'all' ? s.playlist.length - 1 : s.playlist.length - s.currentSongIndex - 1;
      const moreAhead = current ? Math.max(0, aheadAll - tracks.length) : 0;
      // Repeat-all fills native's queue with several laps: Up next shows and counts one.
      const lapAhead = repeatMode === 'all' && current ? aheadAll : null;
      const { undo, redo } = historyLabels(s);
      const key = JSON.stringify([
        current?.id ?? null, moreAhead, lapAhead, undo, redo, s.crossfadeDuration, repeatMode, remoteSkips, s.isShuffled, aiDJ, aiDJTopUpAt, aiDJBatch, aiDJDripEvery, remoteDevice, remoteSong, remoteStart, !!followed,
        s.isPlaying || followed ? null : Math.round(s.currentTime), // paused: native shows this place, and another device can move it
        s.queueUpdatedAt, // stamped a moment after the change itself
        tracks.map((t) => [t.id, t.liked, t.source]), previous.map((t) => [t.id, t.liked]),
      ]);
      topUpAIDJ();
      lookUpLiked([...tracks, ...previous].map((t) => t.id));
      if (key === lastQueueKeyRef.current) return;
      lastQueueKeyRef.current = key;
      void NativeAudio.setQueue({
        tracks,
        moreAhead,
        lapAhead,
        undo,
        redo,
        previous,
        currentSongId: current?.id ?? null,
        ...(s.queueUpdatedAt ? { listAt: deviceTime(s.queueUpdatedAt) } : {}),
        // Shown paused on the native screens while native has nothing loaded (app
        // relaunched); Play there starts it from here (#620).
        current: current ? nativeTrack(current) : null,
        currentAtSec: (followed?.positionMs ?? s.currentTime * 1000) / 1000,
        remotePlaysCurrent: !!followed,
        crossfadeSec: s.crossfadeDuration,
        repeatMode,
        shuffle: s.isShuffled,
        aiDJ,
        aiDJTopUpAt,
        aiDJBatch,
        aiDJDripEvery,
        remoteDevice,
        remoteSong,
        remoteSkips,
      })
        .then(() => nativeLog('info', 'queue', { current: current?.id, next: tracks.length, first: tracks[0]?.id, back: previous.length, crossfadeSec: s.crossfadeDuration, repeat: repeatMode, remoteSkips, aiDJ, ai: tracks.filter((t) => t.source === 'ai' || t.source === 'drip').length }))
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
    const sweepPendingLikes = (known?: { pendingLikes?: NativeRemoteLike[] } | null) => {
      if (!ready) return;
      void (known ? Promise.resolve(known) : NativeAudio.getState())
        .then((st) => {
          if (disposed) return;
          [...(st.pendingLikes ?? [])].sort((a, b) => a.seq - b.seq).forEach(applyRemoteLike);
        })
        .catch((e) => nativeProblem('getState failed', {}, e));
    };

    /** Ask AI DJ to keep enough songs ahead for a locked session (it rate-limits itself). */
    const topUpAIDJ = () => {
      if (holding) return;
      const s = useAudioStore.getState();
      if (s.remoteDevice?.isPlaying && !s.isPlaying) return; // the device that plays does it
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
      const from = atSec > 0.5 ? atSec : 0;
      loadedIdRef.current = song.id;
      wantsRef.current = true;
      pendingSeekRef.current = from ? { songId: song.id, sec: from } : null;
      store.setCurrentTime(from);
      store.setDuration(song.duration || 0);
      resetPerSong(song);
      optsRef.current.setIsLoading(true);
      nativeLog('info', 'play', { songId: song.id, title: song.title || song.name, fromSec: Math.round(from) });
      void NativeAudio.play(from ? { ...nativeTrack(song), atSec: from } : nativeTrack(song)).then((r) => {
        // It starts there by itself (an older app starts at 0:00 and is sent there at the first tick),
        // or JS was asleep when Play was pressed and native started the song: leave it where it is.
        if ((r?.alreadyPlaying || r?.startedAt != null) && pendingSeekRef.current?.songId === song.id) pendingSeekRef.current = null;
      }).catch((e) => {
        nativeProblem('play failed', { songId: song.id }, e);
        optsRef.current.setIsLoading(false);
      });
      pushQueue(); // native now holds the store's song: it may handle lock-screen skips
    };

    /** Make native match the store. Called on every relevant store change. */
    const sync = () => {
      if (!ready || catchingUp || holding) return;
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

    /** When this page last woke up while music played: what was pressed meanwhile is heard now. */
    let wokeAt = 0;
    const heardLate = (e: { at?: number }) => (e.at != null ? Date.now() - e.at > 5000 : Date.now() - wokeAt < 2000);

    /** A lock-screen, headset or native-screen press the store has to act on. */
    const onRemote = (c: NativeRemoteCommand) => {
      const o = optsRef.current;
      const s = useAudioStore.getState();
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
          // would stop the music and leave native on a song the store moved off. What plays on
          // another device is that one's to decide.
          if (s.repeatMode === 'off' && s.currentSongIndex >= s.playlist.length - 1 && !(s.remoteDevice?.isPlaying && !s.isPlaying)) {
            if (goesOnWithAIDJ(s) && !heardLate(c)) {
              nativeLog('info', 'remote next at end of queue: waiting for the AI DJ', { songId: s.playlist[s.currentSongIndex]?.id });
              tellNative('Finding the next song…');
              s.nextSong(true);
            } else {
              // Also one of minutes ago, on the lock screen: now it would skip what you are listening to.
              nativeLog('info', 'remote next at end of queue: ignored', { songId: s.playlist[s.currentSongIndex]?.id });
              topUpAIDJ();
            }
            break;
          }
          o.onRemoteNext();
          break;
        case 'previous':
          o.onRemotePrevious();
          break;
        case 'seek':
          if (c.positionSec == null) break;
          s.setCurrentTime(c.positionSec);
          placePicked();
          // Following another device: Play here then starts where you put it.
          if (!s.isPlaying && s.remoteDevice?.isPlaying) {
            s.setRemoteDevice({ ...s.remoteDevice, currentPositionMs: c.positionSec * 1000, updatedAt: Date.now(), chosenHere: true });
          }
          break;
        case 'speaker': // it plays there already: be its remote, and don't start this phone as well
          useSpeakerOutput.getState().setActive(c.speaker ?? null);
          break;
        case 'takeover': {
          // Play here on a native screen while another device plays: the same takeover
          // as the web play button (the newer play wins and the other device pauses),
          // starting the other device's song where it is now (setIsPlaying works that out).
          const song = s.playlist[s.currentSongIndex] as Song | undefined;
          const from = s.remoteDevice?.deviceName ?? undefined;
          const heardSec = Math.round(s.currentTime);
          if (song) {
            loadedIdRef.current = null;
            resumableId = song.id;
            if (s.isPlaying) sync();
            else s.setIsPlaying(true); // as the web play button does with native audio
          }
          nativeLog('info', 'take over playback', { from, songId: song?.id, heardSec, atSec: Math.round(useAudioStore.getState().currentTime) });
          break;
        }
      }
    };

    void NativeAudio.prepare({ nativePlays: true }).then(() => NativeAudio.getState({ withQueue: true, kept: true }).catch(() => null)).then((st) => {
      if (disposed) return;
      ready = true;
      tagNativeSession();
      nativeLog('info', 'prepared');
      if (!holding && st?.songId && (st.isPlaying || st.queue) && loadedIdRef.current !== st.songId) {
        nativeLog('info', 'native already has a song', { songId: st.songId, playing: st.isPlaying, known: st.queue ? !st.queue.unknown : undefined, count: st.queue?.songs.length });
        hold(st);
      }
      sync();
      pushQueue();
      sendCurrentLike();
      // Likes tapped while this page wasn't listening (e.g. the web view reloaded).
      sweepPendingLikes(st);
    }).catch((e) => nativeProblem('prepare failed', {}, e));

    const unsubscribe = useAudioStore.subscribe((s, prev) => {
      if (holding) {
        if (s.playlist !== prev.playlist || s.isPlaying !== prev.isPlaying || s.queueUpdatedAt !== prev.queueUpdatedAt) void settle();
        return;
      }
      const songChanged = s.playlist[s.currentSongIndex]?.id !== prev.playlist[prev.currentSongIndex]?.id;
      // Another device has just said where this song is, or Play was pressed here while it played
      // it: the store has the place to go on from. Native may still have a copy of its own, paused
      // at an old place, so the song is loaded again.
      const songId = s.playlist[s.currentSongIndex]?.id ?? null;
      const takesOver = !songChanged && s.isPlaying && !prev.isPlaying && !!prev.remoteDevice?.isPlaying;
      const toldPlace = !s.isPlaying && s.remoteDevice !== prev.remoteDevice && s.remoteDevice?.songId === songId && s.currentTime !== prev.currentTime;
      if (songId && (takesOver || toldPlace)) {
        loadedIdRef.current = null;
        resumableId = songId;
      }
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
          || s.aiDJEnabled !== prev.aiDJEnabled
          || s.queueUpdatedAt !== prev.queueUpdatedAt) { // the time of a change comes a moment after it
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
          wokeAt = now;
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

        if (p.countsPlays) return; // native does, and sends it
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
        // `counted`: native keeps the play and sends it. It is there when this page is asleep, killed
        // or without signal. Older apps leave it to the page.
        if (holding) { // where native is now, settle() asks itself
          if (e.counted) return;
          if (e.reason === 'skip') heard.push(() => recordSkip(e.previousSongId, e.previousPositionSec, e.previousDurationSec));
          else if (e.reason !== 'error' && e.reason !== 'previous') heard.push(() => recordPlay(e.previousSongId, e.previousPositionSec, e.previousDurationSec));
          return;
        }
        if (e.reason === 'error') {
          // Not heard: no scrobble/history, and position 0 so nextSong counts no skip.
          nativeProblem('skipped unplayable song', { songId: e.previousSongId, next: e.songId, atSec: Math.round(e.previousPositionSec) });
          if (s.playlist[s.currentSongIndex]?.id === e.previousSongId) s.setCurrentTime(0);
        } else if (e.counted) {
          // nothing to record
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
            // It passed songs over: offline they aren't on the phone, or it hadn't heard of them yet.
            // They stay up next, behind the one it went to, as in its own list.
            const was = useAudioStore.getState();
            const to = was.playlist.findIndex((x, i) => i > was.currentSongIndex && x.id === e.songId);
            if (e.reason !== 'previous' && to > was.currentSongIndex + 1 && was.playlist[was.currentSongIndex]?.id === e.previousSongId) {
              const playlist = [...was.playlist];
              playlist.splice(was.currentSongIndex + 1, 0, ...playlist.splice(to, 1));
              nativeLog('info', 'native passed songs over', { songId: e.songId, count: to - was.currentSongIndex - 1 });
              useAudioStore.setState({ playlist });
            }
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
        if (holding || !song || e.songId !== song.id) return;
        nativeLog('warn', 'native queue ran out', { songId: e.songId, index: s.currentSongIndex, playlist: s.playlist.length });
        const snap = o.playbackSnapshotRef.current;
        if (!o.hasScrobbledRef.current) {
          o.hasScrobbledRef.current = true;
          if (!e.counted) recordPlay(song.id, snap.currentTime, snap.duration);
        }
        // It ended on the locked phone, an hour ago perhaps: opening the app must not start the music.
        const slept = lastTickAtRef.current > 0 && Date.now() - lastTickAtRef.current > JS_SUSPENDED_GAP_MS;
        if (goesOnWithAIDJ(s) && (slept || heardLate(e))) {
          useAudioStore.setState({ currentSongIndex: 0, isPlaying: false });
          return topUpAIDJ();
        }
        s.nextSong();
      }),

      NativeAudio.addListener('remoteCommand', (c) => {
        nativeLog('info', 'remote', { command: c.command });
        if (!holding || c.command === 'speaker') return onRemote(c);
        if (c.command === 'seek') return; // native did it, and says where it is
        if (c.command === 'pause' || (c.command === 'play' && !c.cued)) return void settle();
        if (c.command === 'next' || c.command === 'previous') {
          // Next or Back from native's song: the store needs its list for that.
          return onceFollowing(() => onRemote(c), true);
        }
        letGo();
        onRemote(c);
      }),

      NativeAudio.addListener('remoteLike', (l) => applyRemoteLike(l)),

      // What recordPlay does once a play is saved.
      NativeAudio.addListener('playsSaved', ({ count }) => {
        for (const key of ['most-played-songs', 'top-artists', 'listening-history']) {
          void optsRef.current.queryClient.invalidateQueries({ queryKey: [key] });
        }
        for (let i = 0; i < count; i++) useAudioStore.getState().recordPlayForProfileTrigger();
      }),

      // A native screen started a list and native is already playing it: follow it
      // (player bar, queue, AI DJ, scrobbles) without asking native to start it again.
      // (A shuffled play is followed by a `shuffle` command with the original order.)
      NativeAudio.addListener('queueReplaced', (r) => {
        // The queue the phone kept, started before this page has one. The server has it too, with what the
        // phone doesn't hold (a long list's start, the order shuffle goes back to): wait for it, as for a song
        // that was playing already.
        if (r.unknown === false) return hold();
        followList(r, { playing: true, positionSec: 0, startedAt: stampAfter(useAudioStore.getState().remoteDevice?.playStateUpdatedAt) });
      }),

      // Play next / Add to queue / Up next edits made on a native screen. Native already
      // applied them; the store gets the same edit (so the AI DJ knows what you queued)
      // and its next setQueue matches native's.
      NativeAudio.addListener('queueCommand', (c) => {
        const run = () => {
          if (applyQueueCommand(c)) return;
          nativeLog('warn', 'native queue edit not possible here, sending the queue again', { op: c.op, songId: c.songId });
          lastQueueKeyRef.current = '';
          pushQueue();
        };
        if (!holding || c.op === 'aidj' || c.op === 'settings') return run();
        if (NATIVE_DID.has(c.op)) return; // it's in the list the store will get
        onceFollowing(run);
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
      clearTimeout(holdTimer);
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
