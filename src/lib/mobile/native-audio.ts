/**
 * NativeAudio — web↔native playback bridge (Capacitor plugin).
 *
 * This is the entire surface area that has to move off the web audio pipeline
 * to fix background / lock-screen playback on iOS (#165, #166). Everything else
 * about AIDJ stays in the WKWebView and keeps talking to the server.
 *
 * On iOS (Capacitor native), `registerPlugin` binds to the Swift implementation
 * in mobile/ios-plugin/NativeAudioPlugin.swift. On the web (and SSR), there is
 * no native host, so we fall back to a no-op shim and the app keeps using the
 * existing dual-deck HTMLAudioElement path unchanged. Guard usage with
 * `isNativeAudioAvailable()`.
 *
 * Split (see mobile/README.md):
 *   - the web app remains the source of truth for the queue + recommendations;
 *     useNativeAudioEngine keeps native's copy of the next songs current
 *   - native owns sample playback, crossfades, moving on to the next queued
 *     song while JS is suspended (phone locked), and Now Playing
 *   - native emits position/state/trackChanged events back so the store catches up
 *
 * Adding a method: also add it to mobile/ios-plugin/NativeAudioPlugin.m and as
 * an @objc func in the Swift file; native-bridge-contract.test.ts checks this.
 */

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

/** A track the native player can stream directly (Navidrome stream URL). */
export interface NativeTrack {
  /** AIDJ song id — echoed back in events so the store can correlate. */
  id: string;
  /** Fully-resolved, auth'd stream URL (Navidrome). Native just plays it. */
  url: string;
  title: string;
  artist: string;
  album?: string;
  /** Lock-screen artwork URL (optional). */
  artworkUrl?: string;
  /** Seconds, for MPNowPlayingInfo position state (optional). */
  durationSec?: number;
  /** Starred in the library, so the lock-screen Like shows it (#617). Omitted when unknown. */
  liked?: boolean;
  /**
   * Where it came from, for native's Up next: you (`next` / `queue`), the AI DJ
   * (`drip` right after the current song, `ai` at the end), `autoplay`, `radio`.
   * Omitted for the list you played.
   */
  source?: NativeTrackSource;
  /** For the listening history: native records the plays. */
  genre?: string;
}

export type NativeTrackSource = 'next' | 'queue' | 'drip' | 'ai' | 'autoplay' | 'radio';

/** A Like / Unlike tapped on the lock screen, for the song that was playing then (#617). */
export interface NativeRemoteLike {
  /** Increases with every tap; ack with ackRemoteLikes({ seqs }) once saved. */
  seq: number;
  songId: string;
  liked: boolean;
  title: string;
  artist: string;
}

/** A song as a native screen sends it (stored on the phone, so it plays offline too). */
export interface NativeSongRef {
  id: string;
  title: string;
  artist: string;
  album?: string;
  albumId?: string;
  durationSec?: number;
}

/** A queue edit made on a native screen (positions count from the song after the current one). */
export interface NativeQueueCommand {
  /**
   * `ai`: songs native's AI DJ added at the end (kept as AI DJ picks, not yours).
   * `shuffle`: turn shuffle `on` / off; with `original`, native already played the
   * list shuffled and only says from which order. `repeat`: set `mode`.
   * `aidj`: the AI DJ switch was flipped on a native screen (`on`); the app saves it.
   * `ai`: native's AI DJ topped up with `songs`, after song `after` (the last one it held).
   * `drip`: native's AI DJ dripped `songs` in right after song `after` (a locked phone).
   * `undo` / `redo`: the last edit to the songs ahead. `more`: More like this for the
   * song playing (the result comes back through `notice`).
   * `list`: native wants the whole queue (it holds only the next ones): answer with `queueSongs`.
   * `settings`: the native Settings page read or changed the account's settings: read them again.
   */
  op: 'next' | 'end' | 'remove' | 'move' | 'clear' | 'jump' | 'ai' | 'drip' | 'shuffle' | 'repeat' | 'aidj'
    | 'undo' | 'redo' | 'more' | 'list' | 'settings';
  after?: string;
  on?: boolean;
  original?: string[];
  mode?: 'off' | 'all' | 'one';
  songs?: NativeSongRef[];
  songId?: string;
  position?: number;
  from?: number;
  to?: number;
}

/** A lock-screen, headset or native-screen press for the web app. */
export interface NativeRemoteCommand {
  /** 'takeover': Play here on a native screen while another device plays: take playback over. */
  command: 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'takeover' | 'speaker';
  /** On speaker: the house speaker a native screen moved the music to; left out when it left one. */
  speaker?: { id: string; name: string };
  positionSec?: number;
  /** On play: native has nothing loaded (it only showed the store's song): load it. */
  cued?: boolean;
  /** When it was pressed (ms). A sleeping page hears of it only when it wakes. Builds up to rev49 don't say. */
  at?: number;
}

/** The list native has, for a page that has just loaded (`getState` with `withQueue`). */
export interface NativeList {
  /** Some of the songs before the current one, that one, and what's next. */
  songs: Array<NativeSongRef & { source?: NativeTrackSource }>;
  /** Where the current one is. */
  index: number;
  /** Songs the store had after these: native gets only the next ones of a long queue. */
  moreAhead?: number;
  /** Playing, or going on by itself after a phone call. */
  playing: boolean;
  repeat?: 'off' | 'all' | 'one';
  /** Shuffle is on. (Builds up to rev46 leave it out.) */
  shuffle?: boolean;
  /** Native shuffled it: the song ids in their own order. */
  original?: string[];
  /** Started on a native screen, and no page has followed it yet, so the server doesn't have it. */
  unknown?: boolean;
  /** When the list, the song or play/pause last changed on the phone (ms). */
  changedAt?: number;
  /** When the list itself did: a new one, an edit, the AI DJ. (Builds up to rev50 leave it out.) */
  listAt?: number;
  /** When the music last started (ms). */
  playingSince?: number;
}

export interface NativePlaybackState {
  songId: string | null;
  /** Transport intent: the user asked for playback (may still be buffering). */
  isPlaying: boolean;
  /** Reality: samples are coming out right now (AVPlayer.timeControlStatus == .playing). */
  isAudible?: boolean;
  /** Derived from AVPlayer, never stored: what the listener actually hears. */
  playerState?: 'playing' | 'buffering' | 'paused' | 'ended' | 'failed' | 'idle';
  positionSec: number;
  durationSec: number;
  /** AVAudioSession state, incl. iOS-only 'interrupted'. */
  audioState: 'running' | 'suspended' | 'interrupted' | 'ended' | 'idle';
  /** Automatic stream rebuilds left for the current track. */
  retriesLeft?: number;
  /** Native counts the plays (history and scrobble): the page must not. Older builds leave it out. */
  countsPlays?: boolean;
}

/** Optional tuning for prepare(); all have native defaults. */
export interface NativePrepareOptions {
  /** Paused at least this long → resume rebuilds the stream at the saved position. Default 30. */
  reloadAfterPauseSec?: number;
  /** Not audible this long after a play request → rebuild. Default 8, min 2. */
  stuckTimeoutSec?: number;
  /** Automatic rebuilds per track. Default 3, max 10. */
  retryBudget?: number;
  /** This page leaves counting the plays to native, where it says `counted` / `countsPlays`. */
  nativePlays?: boolean;
}

export interface NativeAudioPlugin {
  /** Configure AVAudioSession category=.playback so audio survives lock/background. */
  prepare(options?: NativePrepareOptions): Promise<void>;

  /**
   * Load + begin playing a track on the primary player, from `atSec` (0 when left out).
   * `startedAt`: it starts there, silent until then (app builds before rev45 ignore `atSec`).
   * `alreadyPlaying`: native had started this song itself while JS was suspended.
   */
  play(track: NativeTrack & { atSec?: number }): Promise<{ alreadyPlaying?: boolean; startedAt?: number } | void>;

  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(options: { positionSec: number }): Promise<void>;

  /**
   * Gapless/crossfade to the next track: native preloads `track` on the second
   * AVPlayer and ramps gains over `durationMs`. This is the dual-deck crossfade,
   * done natively so it survives backgrounding (the web version does not).
   */
  crossfadeTo(options: { track: NativeTrack; durationMs: number }): Promise<void>;

  /**
   * Push the next few tracks (after the current one, in play order). Native
   * crossfades/advances into them by itself (JS is suspended while the phone
   * is locked) and reports each switch with `trackChanged`.
   * `currentSongId` = the song these follow; native drops tracks it already
   * played if JS sends a queue before hearing about a native transition.
   */
  setQueue(options: {
    tracks: NativeTrack[];
    /** Songs in the queue after `tracks` (native gets only the next ones), for its count. */
    moreAhead?: number;
    /** On repeat-all, how many of `tracks` are one lap: Up next shows those. Null when it doesn't go round. */
    lapAhead?: number | null;
    /** What undo / redo in Up next would do ("removing “Title”"); null when there's nothing. */
    undo?: string | null;
    redo?: string | null;
    /** The songs before the current one, nearest first: where a native Back goes. */
    previous?: NativeTrack[];
    currentSongId: string | null;
    /** When this list last changed (ms, this device's clock): native keeps it with the list. */
    listAt?: number;
    crossfadeSec: number;
    repeatMode: 'off' | 'all' | 'one';
    /** Shuffle on (native's Now Playing shows it). */
    shuffle?: boolean;
    /** The AI DJ is on: native tops up a locked phone's queue only then. */
    aiDJ?: boolean;
    /** The AI DJ's queue threshold: native tops up a locked phone once this many songs or fewer are left. */
    aiDJTopUpAt?: number;
    /** The AI DJ's batch size: how many songs native adds each time. */
    aiDJBatch?: number;
    /** The AI DJ's drip: one pick every this many songs (native drips while locked). */
    aiDJDripEvery?: number;
    /**
     * Another device is playing (Spotify Connect-style): its name, and what it plays as
     * "Title · Artist". Native shows "Playing on …" with Play here; null when this
     * phone is the player.
     */
    remoteDevice?: string | null;
    /** The store's song and position, for native to show while it has nothing loaded. */
    current?: NativeTrack | null;
    currentAtSec?: number;
    /** `remoteDevice` plays `current`: it moves on from `currentAtSec`, and a copy paused here is at an old place. */
    remotePlaysCurrent?: boolean;
    remoteSong?: string | null;
    /**
     * 'native': lock-screen Next/Back move through the queue natively (reported
     * as trackChanged 'skip' / 'previous'). 'js': send them to JS as remoteCommand
     * (a house speaker or another device is playing). Default 'js'.
     */
    remoteSkips?: 'native' | 'js';
  }): Promise<void>;

  /**
   * Includes the lock-screen likes not acked yet (a reloaded page applies them).
   * `withQueue`: also the list native has, when it has a song loaded. `kept`: and the one it kept on the
   * phone from last time, paused. (A page that doesn't say so would take that for newer than it is.)
   */
  getState(options?: { withQueue?: boolean; kept?: boolean }): Promise<NativePlaybackState & { pendingLikes?: NativeRemoteLike[]; queue?: NativeList }>;

  /** A short message on the native screens (what came of something asked for there). */
  notice(options: { text: string }): Promise<void>;

  /** The whole queue, the song playing first: the answer to queueCommand `list`. */
  queueSongs(options: { songs: NativeSongRef[] }): Promise<void>;

  /** Tell native whether a song is starred (the playing one, or when its star changes). */
  setNowPlayingLiked(options: { songId: string; liked: boolean }): Promise<void>;
  /**
   * Open the native two-deck DJ screen (proof of concept, iOS 15+). Pauses the
   * normal player. `origin` is the server the DJ screen calls (playlists, grids, streams).
   */
  openDJ(options: { origin: string }): Promise<void>;

  /**
   * Visualizer sound (rev 7): while enabled, native taps the playing audio and
   * sends `audioFrame` events (~`fps`/s, app in front and playing). `offsetMs`
   * delays the frames further, on top of the output latency iOS reports.
   */
  setVisualizer(options: { enabled: boolean; fps?: number; offsetMs?: number }): Promise<void>;

  /** Offline mode (rev 9, iOS 15+): the songs stored on the phone, playable with no network. */
  openOffline(): Promise<void>;
  /** Load the server's page again (offline.html's and offline mode's "Try again"). */
  reloadApp(): Promise<void>;

  /** The web app saved these lock-screen likes (or dropped them for a newer tap); native forgets them. */
  ackRemoteLikes(options: { seqs: number[] }): Promise<void>;

  /**
   * Next was pressed in the page, about to `play` another song. Native records the play of this one,
   * and only the page knows that it was skipped. `counted` false: native isn't playing it, record it here.
   */
  songSkipped(options: { songId: string }): Promise<{ counted: boolean }>;

  /** Position ticks (~1Hz) for the scrubber + MPNowPlayingInfo. */
  addListener(
    eventName: 'positionChange',
    cb: (s: NativePlaybackState) => void,
  ): Promise<PluginListenerHandle>;

  /** Native moved to another track by itself (auto crossfade, end of track, repeat-one, lock-screen Next/Back). */
  addListener(
    eventName: 'trackChanged',
    cb: (e: {
      songId: string;
      previousSongId: string;
      previousPositionSec: number;
      previousDurationSec: number;
      /**
       * 'error' = the previous track couldn't be played and was skipped.
       * 'skip' / 'previous' = lock-screen Next / Back (the user's choice).
       * 'sleep' = the sleep timer stopped at the end of the song: native moved to the next one, paused.
       */
      reason: 'crossfade' | 'ended' | 'repeat' | 'error' | 'skip' | 'previous' | 'sleep';
      /** Native counted this song toward its own AI DJ drip (app not in front). */
      nativeDrips?: boolean;
      /** Native keeps the previous song's play and sends it, also later without signal: don't record it. */
      counted?: boolean;
    }) => void,
  ): Promise<PluginListenerHandle>;

  /** Track finished and the native queue was empty (end of the queue). `at`: when (ms). Builds up to rev49 don't say. */
  addListener(
    eventName: 'trackEnded',
    cb: (s: { songId: string; counted?: boolean; at?: number }) => void,
  ): Promise<PluginListenerHandle>;

  /** The server has this many more plays, just made or kept since there was no signal. */
  addListener(eventName: 'playsSaved', cb: (p: { count: number }) => void): Promise<PluginListenerHandle>;

  /** Lock-screen / headset command → store reacts (Media Session equivalent). */
  addListener(eventName: 'remoteCommand', cb: (c: NativeRemoteCommand) => void): Promise<PluginListenerHandle>;

  /** Like / Unlike on the lock screen or in Control Center (#617). Ack it once applied. */
  addListener(
    eventName: 'remoteLike',
    cb: (l: NativeRemoteLike) => void,
  ): Promise<PluginListenerHandle>;

  /** Transitions only (interruption, pause/play, buffering, ended, failed, track change). */
  addListener(
    eventName: 'audioStateChange',
    cb: (s: NativePlaybackState) => void,
  ): Promise<PluginListenerHandle>;

  /** Native-side log line (stalls, timeControlStatus, interruptions, network). Debug only. */
  addListener(
    eventName: 'diagnostic',
    cb: (d: { message: string; positionSec: number; songId?: string }) => void,
  ): Promise<PluginListenerHandle>;

  /** A queue edit made on a native screen; native already applied it. */
  addListener(eventName: 'queueCommand', cb: (c: NativeQueueCommand) => void): Promise<PluginListenerHandle>;

  /**
   * A native screen started playing this list from `index` (native owns it); the web app follows. Also the
   * queue kept on the phone, when it was started before the page had its own (`Partial`: older builds send less).
   */
  addListener(
    eventName: 'queueReplaced',
    cb: (r: Pick<NativeList, 'songs' | 'index'> & Partial<NativeList>) => void,
  ): Promise<PluginListenerHandle>;

  /** A mono window of what is playing (both decks mixed): Int16 LE samples, base64. */
  addListener(
    eventName: 'audioFrame',
    cb: (f: { sr: number; pcm: string }) => void,
  ): Promise<PluginListenerHandle>;

  /** Native rebuilt the stream to recover (long pause, stall, failure, network back). */
  addListener(
    eventName: 'recovery',
    cb: (r: { reason: string; positionSec: number; retriesLeft: number }) => void,
  ): Promise<PluginListenerHandle>;
}

/** True only inside the iOS Capacitor shell with the native plugin present. */
export function isNativeAudioAvailable(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === 'ios' &&
    Capacitor.isPluginAvailable('NativeAudio')
  );
}

/**
 * Web/SSR no-op shim. Keeps every call safe to make from shared store code:
 * on the web these resolve/immediately no-op and the existing HTMLAudioElement
 * pipeline stays in charge.
 */
const webShim: NativeAudioPlugin = {
  async prepare() {},
  async play() {},
  async pause() {},
  async resume() {},
  async seek() {},
  async crossfadeTo() {},
  async setQueue() {},
  async setNowPlayingLiked() {},
  async ackRemoteLikes() {},
  async songSkipped() { return { counted: false }; },
  async notice() {},
  async queueSongs() {},
  async openDJ() {},
  async setVisualizer() {},
  async openOffline() {},
  async reloadApp() {},
  async getState() {
    return {
      songId: null, isPlaying: false, isAudible: false, playerState: 'idle',
      positionSec: 0, durationSec: 0, audioState: 'idle', retriesLeft: 0,
    };
  },
  async addListener() {
    return { remove: async () => {} } as PluginListenerHandle;
  },
};

/**
 * The plugin handle. `registerPlugin` returns the native proxy on iOS and the
 * provided web fallback everywhere else, so importing this is always safe.
 */
export const NativeAudio: NativeAudioPlugin = registerPlugin<NativeAudioPlugin>('NativeAudio', {
  web: webShim,
});
