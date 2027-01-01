/**
 * Cross-Device Playback Sync Hook
 *
 * Connects the audio store to the server via:
 * - REST API for persistent state (on mount, visibility change, debounced writes)
 * - WebSocket for real-time sync between devices
 *
 * Uses per-field timestamps for conflict resolution.
 */

import { shouldRestartOnPrevious, RESTART_CURRENT_EVENT } from '@/lib/player/previous';
import { useEffect, useRef, useMemo } from 'react';
import { useAudioStore } from '../stores/audio';
import { createReconnectingWebSocket, type ReconnectingWebSocket } from '../utils/websocket';
import authClient from '../auth/auth-client';
import { getDeviceInfo } from '../utils/device';
import { noteServerTime, serverIso, serverTime, stampAfter } from '../utils/server-clock';
import { labLog, pageId } from '../dj-lab/log';
import { isReleasedCopy, releaseReplacedCopy } from '../services/replaced-copy';
import { externalAudioOwner } from '../utils/audio-owner';
import { songSource } from '../player/song-source';
import { toSyncSong } from '../types/sync';
import type { PlaybackStateResponse } from '../types/sync';
import {
  markTransferStarted,
  noteSourceHandoff,
  parseHandoff,
  requestHandoffSeek,
  resolveTransferPosition,
  takeRecentHandoff,
  type HandoffPosition,
} from '../services/playback-handoff';

// Debounce delay for pushing state to server (ms)
const SYNC_DEBOUNCE_MS = 2000;
// Heartbeat interval (ms)
const HEARTBEAT_INTERVAL_MS = 30000;
// Guard flag: prevents the store subscription from re-broadcasting state
// that was just received from a remote device (avoids ping-pong loops)
let applyingRemoteState = false;
// Module-level WS reference for sending messages from outside the hook
let _wsRef: WebSocket | null = null;
/** The last change couldn't be sent, the socket was down: the other devices haven't heard it. */
let unsent = false;

/** A device that hasn't heard that we took over is told again, but not at each thing it says. */
const TELL_AGAIN_MS = 3000;
let toldAgainAt = 0;

/**
 * While a song plays its place is saved this often, and at once when it jumps (a seek). Closing the
 * app gives no time for it: on 2026-12-22 at 12:40 a song closed a minute in opened at 0:01.
 */
const SAVE_PLACE_EVERY_MS = 10_000;
/** Further than this between two ticks isn't playing on: somebody moved it, or the page slept. */
const JUMP_SEC = 2;
/** Dragging along a song is one jump, not thirty. */
const JUMP_PAUSE_MS = 1000;
let placeSavedAt = 0;
let placeSavedOf: string | undefined;
let placeTimer: ReturnType<typeof setTimeout> | null = null;

/** How long the playback socket may go without hearing anything (it acks a heartbeat every 30 s). */
const SYNC_STALE_MS = 75_000;

/**
 * Re-check who is playing: reconnect the socket if it died (iOS kills a suspended
 * app's connection without telling it) and re-read the server's state. For the
 * device picker, so a phone that missed a takeover doesn't think it still plays.
 */
export function reviveSync(): void {
  (_wsRef as ReconnectingWebSocket | null)?.revive?.();
  void fetchAndReconcileState();
}

/** Tests only: the socket the module-level senders use. */
export function __setPlaybackSocketForTests(ws: WebSocket | null): void {
  _wsRef = ws;
}

/**
 * Send a custom message to other devices via the playback WebSocket.
 * Used for cross-device cache invalidation (e.g., feedback/like updates).
 */
export function sendPlaybackMessage(type: string, payload?: Record<string, unknown>): void {
  if (!_wsRef || _wsRef.readyState !== WebSocket.OPEN) return;
  const deviceInfo = getDeviceInfo();
  _wsRef.send(JSON.stringify({ type, deviceId: deviceInfo.deviceId, payload }));
}

/**
 * Send a remote command (play/pause/next/previous/seek/volume) to the active
 * player device via WebSocket.
 *
 * This uses the 'command' message type which the server broadcasts to ALL
 * connected devices (including the sender). The receiving handler at
 * handleIncomingMessage → 'remote_command' executes the action only on the
 * device that is currently playing (the active player).
 *
 * Use this when the local device is NOT the active player — e.g., when
 * viewing a remote playback session and pressing skip/play/pause. Without
 * this, those actions only update local state and rely on state sync, which
 * gets blocked by the "playing device is authoritative" guard in
 * applyServerState().
 */
export function sendRemoteCommand(action: string, value?: unknown): void {
  if (!_wsRef || _wsRef.readyState !== WebSocket.OPEN) return;
  const deviceInfo = getDeviceInfo();
  _wsRef.send(JSON.stringify({
    type: 'command',
    deviceId: deviceInfo.deviceId,
    payload: { action, value },
  }));
}

/**
 * Debounce a function call. Returns a cancel function.
 */
function createDebounced(fn: () => void, delay: number): { trigger: () => void; cancel: () => void; flush: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    trigger: () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delay);
    },
    cancel: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    flush: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
        fn();
      }
    },
  };
}

/**
 * The pre-shuffle order, so another device (or this one after a reload) can
 * restore it when shuffle is turned off. Capped like the server's queue.
 */
const MAX_ORIGINAL_QUEUE = 500;
function originalQueueForSync(state: ReturnType<typeof useAudioStore.getState>) {
  return state.isShuffled ? state.originalQueue.slice(0, MAX_ORIGINAL_QUEUE).map(toSyncSong) : [];
}

/** The queue as it is sent and saved, each song with who added it. */
function queueForSync(state: ReturnType<typeof useAudioStore.getState>) {
  return state.playlist.map((song) => {
    const source = songSource(song.id, state);
    return source ? { ...toSyncSong(song), source } : toSyncSong(song);
  });
}

/**
 * When the position we hold was true: now while this device plays. Paused, or following another
 * device, it is as old as its stamp: "now" made a paused phone's old place, or one only heard
 * from the player, win over where the music really is.
 */
function positionStamp(state: ReturnType<typeof useAudioStore.getState>, now: string): string {
  return state.isPlaying ? now : state.positionUpdatedAt || now;
}

/**
 * Push current audio store state to server via REST, with the time its
 * position was true so the server can resolve conflicts.
 */
async function pushStateToServer(): Promise<void> {
  const state = useAudioStore.getState();
  const deviceInfo = getDeviceInfo();
  const now = serverIso();
  const positionUpdatedAt = positionStamp(state, now);

  placeSavedAt = Date.now();
  placeSavedOf = state.playlist[state.currentSongIndex]?.id;
  if (state.isPlaying) useAudioStore.setState({ positionUpdatedAt });

  try {
    await fetch('/api/playback/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        queue: queueForSync(state),
        originalQueue: originalQueueForSync(state),
        currentIndex: state.currentSongIndex,
        currentPositionMs: Math.floor((state.currentTime ?? 0) * 1000),
        isPlaying: state.isPlaying,
        volume: state.volume,
        isShuffled: state.isShuffled,
        deviceId: deviceInfo.deviceId,
        deviceName: deviceInfo.deviceName,
        deviceType: deviceInfo.deviceType,
        queueUpdatedAt: state.queueUpdatedAt ?? now,
        positionUpdatedAt,
        playStateUpdatedAt: state.playStateUpdatedAt ?? now,
      }),
    });
  } catch (err) {
    console.warn('[PlaybackSync] Failed to push state:', err);
  }
}

/** Save only where the song is: the queue is long and hasn't changed. */
async function savePlace(): Promise<void> {
  const state = useAudioStore.getState();
  const songId = state.playlist[state.currentSongIndex]?.id;
  if (!songId) return;
  const positionUpdatedAt = serverIso();
  placeSavedAt = Date.now();
  placeSavedOf = songId;
  useAudioStore.setState({ positionUpdatedAt });
  try {
    const res = await fetch('/api/playback/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      keepalive: true, // small enough to go out while the page closes
      body: JSON.stringify({ positionSongId: songId, currentPositionMs: Math.floor((state.currentTime ?? 0) * 1000), positionUpdatedAt }),
    });
    // The server has another song: our last full save never got there.
    if (res.ok && (await res.json())?.otherSong && useAudioStore.getState().isPlaying) await pushStateToServer();
  } catch (err) {
    console.warn('[PlaybackSync] Failed to save the place:', err);
  }
}

/** The song jumped here: save that now, and tell the devices that follow it. */
function placeJumped(): void {
  if (placeTimer) return; // the last place of a drag is the one that counts
  const go = () => {
    placeTimer = null;
    void savePlace();
    if (useAudioStore.getState().isPlaying) broadcastStateViaWS(_wsRef);
  };
  const wait = placeSavedAt + JUMP_PAUSE_MS - Date.now();
  if (wait <= 0) go();
  else placeTimer = setTimeout(go, wait);
}

/**
 * You moved the song while it is paused: call this, a changed place says nothing by itself then (it
 * can be an old one, just read back). While it plays the jump is seen; while another device plays
 * the place is that device's.
 */
export function placePicked(): void {
  const { isPlaying, remoteDevice } = useAudioStore.getState();
  if (!isPlaying && !remoteDevice?.isPlaying) placeJumped();
}

/**
 * Push state via navigator.sendBeacon — used during page unload where
 * fetch() is unreliable.  Fire-and-forget; cookies are included automatically.
 */
function pushStateViaBeacon(): void {
  if (typeof navigator === 'undefined' || !navigator.sendBeacon) return;

  const state = useAudioStore.getState();
  if (state.playlist.length === 0) return;

  const deviceInfo = getDeviceInfo();
  const now = serverIso();

  const body = JSON.stringify({
    queue: queueForSync(state),
    originalQueue: originalQueueForSync(state),
    currentIndex: state.currentSongIndex,
    currentPositionMs: Math.floor((state.currentTime ?? 0) * 1000),
    isPlaying: state.isPlaying,
    volume: state.volume,
    isShuffled: state.isShuffled,
    deviceId: deviceInfo.deviceId,
    deviceName: deviceInfo.deviceName,
    deviceType: deviceInfo.deviceType,
    queueUpdatedAt: state.queueUpdatedAt ?? now,
    positionUpdatedAt: positionStamp(state, now),
    playStateUpdatedAt: state.playStateUpdatedAt ?? now,
  });

  navigator.sendBeacon('/api/playback/state', new Blob([body], { type: 'application/json' }));
}

/**
 * The server says nobody plays, since `closedAt`: a connection of ours closed (another network, or the
 * page slept) and it took us off. We do play: say so, as of just after that. With our older play the
 * server would refuse it until we pause; as of now it would win from a device that started meanwhile.
 */
function sayStillPlaying(closedAt: string | null | undefined): void {
  const { isPlaying, playStateUpdatedAt } = useAudioStore.getState();
  if (!isPlaying || isReleasedCopy()) return;
  const at = Date.parse(closedAt ?? '');
  if (at >= Date.parse(playStateUpdatedAt || '1970')) useAudioStore.setState({ playStateUpdatedAt: new Date(at + 1).toISOString() });
  broadcastStateViaWS(_wsRef);
  void pushStateToServer();
}

/**
 * Fetch server state and reconcile with local state
 */
async function fetchAndReconcileState(): Promise<PlaybackStateResponse | null> {
  try {
    const res = await fetch('/api/playback/state', {
      credentials: 'include',
    });
    if (!res.ok) return null;

    const server: PlaybackStateResponse = await res.json();
    const store = useAudioStore.getState();

    // Apply server state where it's newer
    if (store.applyServerState) {
      applyingRemoteState = true;
      store.applyServerState(server);
      applyingRemoteState = false;
    }
    if (!server.isPlaying && !server.activeDevice?.id) sayStillPlaying(server.playStateUpdatedAt);
    return server;
  } catch (err) {
    console.warn('[PlaybackSync] Failed to fetch state:', err);
    return null;
  }
}

/**
 * Say that this device is here, for the device picker. The answer has the server's time: asked every
 * time, because a computer can put its clock right while the page is open.
 */
async function registerDevice(): Promise<void> {
  const askedAt = Date.now();
  const res = await fetch('/api/playback/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(getDeviceInfo()),
  });
  noteServerTime((await res.json())?.device?.lastSeenAt, askedAt);
}

/** This device's song and position right now, for a transfer handoff (#584). */
function currentHandoff(): HandoffPosition | null {
  const s = useAudioStore.getState();
  const songId = s.playlist[s.currentSongIndex]?.id;
  if (!songId) return null;
  const positionMs = Math.max(0, Math.round((s.currentTime ?? 0) * 1000));
  return { songId, positionMs };
}

/**
 * Pick the start position for a transfer to this device and seek the deck
 * there before playback starts (#584).
 */
function startTransferredPlayback(opts: {
  server: PlaybackStateResponse | null;
  payloadHandoff: HandoffPosition | null;
  sourceWasPlaying: boolean;
}): void {
  const s = useAudioStore.getState();
  const song = s.playlist[s.currentSongIndex];
  if (song?.id) {
    const now = Date.now();
    // The stored position only counts if it's for this song (our newer queue may have won)
    const serverOnSong = opts.server?.queue?.[opts.server.currentIndex]?.id === song.id;
    const position = resolveTransferPosition({
      songId: song.id,
      durationMs: song.duration ? song.duration * 1000 : null,
      handoff: takeRecentHandoff(song.id, now),
      payload: opts.payloadHandoff,
      serverPositionMs: serverOnSong && opts.server ? opts.server.currentPositionMs : Math.round((s.currentTime ?? 0) * 1000),
      serverPositionUpdatedAt: serverOnSong ? opts.server?.positionUpdatedAt : null,
      sourceWasPlaying: serverOnSong && opts.sourceWasPlaying,
      now: serverTime(),
    });
    const positionSec = position.positionMs / 1000;
    console.log(`[PlaybackSync] Transfer to this device — starting at ${positionSec.toFixed(1)}s (${position.source})`);
    s.setCurrentTime(positionSec);
    markTransferStarted(song.id, position, now);
    // Seek before play: the deck may already hold this song at 0:00
    requestHandoffSeek({ songId: song.id, positionSec }, now);
  }
  // It was asked to hand over: this isn't a Play here that has to work out where it is.
  if (s.remoteDevice?.isPlaying) s.setRemoteDevice({ ...s.remoteDevice, isPlaying: false });
  s.setIsPlaying(true);
}

/**
 * Broadcast state update to other devices via WebSocket
 */
function broadcastStateViaWS(ws: WebSocket | null, extra?: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) { unsent = true; return; }
  unsent = false;

  const state = useAudioStore.getState();
  const deviceInfo = getDeviceInfo();

  ws.send(JSON.stringify({
    type: 'state_update',
    deviceId: deviceInfo.deviceId,
    payload: {
      ...extra,
      queue: queueForSync(state),
      originalQueue: originalQueueForSync(state),
      currentIndex: state.currentSongIndex,
      currentPositionMs: Math.floor((state.currentTime ?? 0) * 1000),
      isPlaying: state.isPlaying,
      volume: state.volume,
      isShuffled: state.isShuffled,
      deviceId: deviceInfo.deviceId,
      deviceName: deviceInfo.deviceName,
      queueUpdatedAt: state.queueUpdatedAt,
      positionUpdatedAt: positionStamp(state, serverIso()),
      playStateUpdatedAt: state.playStateUpdatedAt,
    },
  }));
}

/**
 * The store catches up with the iOS app's own player (`apply`): that was playing before this
 * page was there, or a native screen started something. Tells the server and the other
 * devices, with the time stamps `apply` sets: they say when the music started, so if another
 * device plays too, the newer play wins. `ask`: one may be, have it say so.
 */
export function announcePlayback(apply: () => void, opts: { ask?: boolean } = {}): void {
  const outer = applyingRemoteState;
  applyingRemoteState = true; // it has its stamps: not a change to stamp again
  try {
    apply();
  } finally {
    applyingRemoteState = outer;
  }
  broadcastStateViaWS(_wsRef);
  void pushStateToServer();
  if (opts.ask && _wsRef?.readyState === WebSocket.OPEN) {
    _wsRef.send(JSON.stringify({ type: 'sync_request', deviceId: getDeviceInfo().deviceId, pageId: pageId() }));
  }
}

/**
 * Ask any mounted feedback consumers (PlayerBar, hearts) to re-pull like/star
 * state. Reuses the cross-device `playback-feedback-update` event, whose handler
 * invalidates `queryKeys.feedback.all()`. Used on tab focus and WS reconnect to
 * catch out-of-band changes — e.g. a song unstarred directly in the Navidrome
 * client while we were away, which emits no WS message of its own. See #139.
 */
function refreshFeedbackCache(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('playback-feedback-update'));
}

/**
 * Handle incoming WS messages from other devices
 */
export function handleIncomingMessage(
  msg: Record<string, unknown>,
  deviceId: string,
): void {
  const store = useAudioStore.getState();
  // a copy that let go for a newer one stays out of the way: it doesn't answer sync requests with its
  // old queue or take remote commands (#445)
  if (isReleasedCopy()) return;

  switch (msg.type) {
    case 'state': {
      // Another device pushed state — update remote device indicator
      // with song info AND apply queue/position to the main PlayerBar.
      // Wrap the ENTIRE handler in applyingRemoteState to prevent the store
      // subscription from detecting intermediate state changes and re-broadcasting.
      const payload = msg.payload as Record<string, unknown> | undefined;
      if (!payload) break;

      applyingRemoteState = true;
      try {
        // Extract current song info from the queue
        const queue = payload.queue as Array<{ id?: string; name?: string; title?: string; artist?: string; duration?: number }> | undefined;
        const currentIndex = payload.currentIndex as number | undefined;
        const currentSong = queue && typeof currentIndex === 'number' ? queue[currentIndex] : null;
        const remoteIsPlaying = (payload.isPlaying as boolean) ?? false;
        const remoteDeviceId = (payload.deviceId as string | undefined) ?? null;

        // During a WS reconnect the old and new sockets briefly coexist; the
        // server broadcasts a fresh state_update from the new socket to the
        // old (still-registered) socket, and the client sees its own deviceId
        // echoed back. Treat that as a no-op instead of a remote takeover.
        const isOwnEcho = remoteDeviceId !== null && remoteDeviceId === deviceId;

        // TAKEOVER: If remote device started playing and local is also playing,
        // the device with the newer playStateUpdatedAt wins. Pause the loser.
        if (!isOwnEcho && remoteIsPlaying && store.isPlaying) {
          const remotePlayTs = (payload.playStateUpdatedAt as string) ?? '';
          const localPlayTs = store.playStateUpdatedAt ?? '';
          if (remotePlayTs > localPlayTs) {
            // Remote device started playing more recently — pause local playback
            console.log('[PlaybackSync] Remote device took over playback, pausing local');
            const handoff = currentHandoff();
            store.markUserPause();
            store.setIsPlaying(false);
            // Pause the actual audio element
            if (typeof document !== 'undefined') {
              document.querySelectorAll('audio').forEach(a => {
                if (!a.paused) a.pause();
              });
            }
            // It went on from where it thought we were: say exactly where, as in a transfer.
            if (handoff && remoteDeviceId) {
              broadcastStateViaWS(_wsRef, { handoff: { ...handoff, targetDeviceId: remoteDeviceId } });
            }
          } else if (remotePlayTs < localPlayTs) {
            // We started later, so it hasn't heard: that message was lost (the socket was down, or
            // dead while it still said open). Tell it again, and take nothing from it: what it plays
            // is about to stop.
            const since = Date.now() - toldAgainAt;
            if (since < 0 || since >= TELL_AGAIN_MS) {
              toldAgainAt = Date.now();
              console.log('[PlaybackSync] Remote device still plays: telling it again that we took over');
              broadcastStateViaWS(_wsRef);
            }
            break;
          }
        }

        // If this is our own echo, skip the remote-device indicator and
        // applyServerState too — the local state is already authoritative,
        // and applying it back to ourselves risks overwriting fresh changes
        // with the stale snapshot the echo contains.
        if (isOwnEcho) {
          break;
        }

        if (remoteDeviceId === null && !remoteIsPlaying && store.isPlaying) {
          sayStillPlaying(payload.playStateUpdatedAt as string | undefined);
          break;
        }

        // Of the others, the one that started last has the music. A third device that is paused, or has
        // just stopped for that one, doesn't hide it.
        const holder = store.remoteDevice;
        const hasIt = remoteDeviceId === null || !holder?.isPlaying || holder.deviceId === remoteDeviceId
          || (remoteIsPlaying && ((payload.playStateUpdatedAt as string) ?? '') >= (holder.playStateUpdatedAt ?? ''));

        // The device we took playback from, sending its exact position as it
        // paused (#584). If we already started on an estimate, fix the deck.
        const handoffMsg = payload.handoff as { targetDeviceId?: unknown } | undefined;
        if (handoffMsg && handoffMsg.targetDeviceId === deviceId) {
          const handoff = parseHandoff(handoffMsg);
          if (handoff) {
            const aheadMs = noteSourceHandoff(handoff);
            if (aheadMs !== null) {
              console.log(`[PlaybackSync] Transfer handoff: correcting start by ${(-aheadMs / 1000).toFixed(1)}s`);
              requestHandoffSeek({ songId: handoff.songId, shiftSec: aheadMs / 1000 });
            }
          }
        }

        // Update the remote device indicator (green bubble)
        const heardAt = Date.now(); // its position is from now, whatever stamp comes with it
        if (store.setRemoteDevice && hasIt) {
          store.setRemoteDevice({
            deviceId: (payload.deviceId as string) ?? null,
            deviceName: (payload.deviceName as string) ?? null,
            isPlaying: remoteIsPlaying,
            songId: currentSong?.id ?? null,
            songName: currentSong?.title || currentSong?.name || null,
            artist: currentSong?.artist || null,
            currentPositionMs: (payload.currentPositionMs as number) ?? undefined,
            durationMs: currentSong?.duration ? currentSong.duration * 1000 : undefined,
            updatedAt: heardAt,
            playStateUpdatedAt: (payload.playStateUpdatedAt as string) ?? null,
          });
        }

        // Also apply the full state to the main PlayerBar (queue, position, etc.)
        // so the desktop shows the same song the mobile is playing
        if (store.applyServerState && payload.queue) {
          store.applyServerState({
            queue: payload.queue as PlaybackStateResponse['queue'],
            originalQueue: (payload.originalQueue ?? payload.queue) as PlaybackStateResponse['originalQueue'],
            currentIndex: (payload.currentIndex as number) ?? 0,
            currentPositionMs: (payload.currentPositionMs as number) ?? 0,
            isPlaying: remoteIsPlaying,
            volume: (payload.volume as number) ?? store.volume,
            isShuffled: (payload.isShuffled as boolean) ?? false,
            activeDevice: {
              id: (payload.deviceId as string) ?? null,
              name: (payload.deviceName as string) ?? null,
              type: null,
            },
            queueUpdatedAt: (payload.queueUpdatedAt as string) ?? '',
            positionUpdatedAt: hasIt ? (payload.positionUpdatedAt as string) ?? '' : '',
            playStateUpdatedAt: (payload.playStateUpdatedAt as string) ?? '',
            updatedAt: new Date().toISOString(),
          }, heardAt);
          if (!hasIt) store.setRemoteDevice(holder); // it set the one that spoke
        }
      } finally {
        applyingRemoteState = false;
      }
      break;
    }

    case 'remote_command': {
      // A non-playing device sent a transport command (next/prev/play/pause/seek)
      // to this device via sendRemoteCommand(). The server broadcasts 'command'
      // messages to ALL devices (broadcastToAllDevices), but only the active
      // player (isPlaying === true) executes the action. After execution, the
      // store subscription detects the state change and broadcasts a state_update
      // so all devices converge.
      const payload = msg.payload as { action: string; value?: unknown } | undefined;
      if (!payload) break;

      // Only apply if this device is the active player
      if (!store.isPlaying) break;

      switch (payload.action) {
        case 'play':
          store.setIsPlaying(true);
          break;
        case 'pause':
          store.markUserPause();
          store.setIsPlaying(false);
          break;
        case 'next':
          store.nextSong(true); // somebody pressed it, there
          break;
        case 'previous':
          // same rule as this device's own Back button; only PlayerBar can seek the deck
          if (shouldRestartOnPrevious(store.currentTime)) window.dispatchEvent(new Event(RESTART_CURRENT_EVENT));
          else store.previousSong();
          break;
        case 'seek':
          if (typeof payload.value === 'number') {
            store.setCurrentTime(payload.value); // a jump: it is saved, and the others hear of it
            const song = store.playlist[store.currentSongIndex];
            if (song) requestHandoffSeek({ songId: song.id, positionSec: payload.value }); // the player too
          }
          break;
        case 'volume':
          if (typeof payload.value === 'number') {
            store.setVolume(payload.value);
          }
          break;
      }
      break;
    }

    case 'transfer': {
      // Playback transferred between devices
      const payload = msg.payload as { targetDeviceId?: string; play?: boolean; position?: unknown } | undefined;
      if (!payload) break;

      if (payload.targetDeviceId === deviceId) {
        // Transfer TO this device — fetch full state from server and apply,
        // then honor payload.play. applyServerState deliberately never sets
        // isPlaying=true (browser autoplay policy on the remote-state path),
        // so transfer-to-self has to flip it explicitly. The user clicked
        // the picker in DevicePicker → fresh gesture activation, so play()
        // will work even after the WS round-trip.
        //
        // Position (#584): the DB position is only as fresh as the source's
        // last push, so note now whether the source was playing (its position
        // kept moving since) and prefer the exact handoff it sends.
        const sourceWasPlaying = !!store.remoteDevice?.isPlaying;
        const payloadHandoff = parseHandoff(payload.position);
        void (async () => {
          const server = await fetchAndReconcileState();
          if (payload.play) {
            startTransferredPlayback({ server, payloadHandoff, sourceWasPlaying });
          }
        })();
      } else if (store.isPlaying) {
        // Transfer AWAY from this device — pause and show indicator.
        // Hand the exact position to the target first (#584): stamp it so the
        // pause's push and broadcast carry it fresh, and tell the target.
        const handoff = currentHandoff();
        if (handoff) {
          useAudioStore.setState({
            currentTime: handoff.positionMs / 1000,
            positionUpdatedAt: serverIso(),
          });
        }
        store.markUserPause();
        store.setIsPlaying(false);
        if (handoff) {
          broadcastStateViaWS(_wsRef, { handoff: { ...handoff, targetDeviceId: payload.targetDeviceId } });
        }
        if (store.setRemoteDevice) {
          store.setRemoteDevice({
            deviceId: payload.targetDeviceId ?? null,
            deviceName: null,
            isPlaying: true,
          });
        }
      }
      break;
    }

    case 'sync_request': {
      // Another device wants our state — respond if we have a queue
      // (not just when playing, so paused devices with a valid queue also reply)
      if (store.playlist.length > 0) {
        broadcastStateViaWS(_wsRef);
        pushStateToServer();
      }
      break;
    }

    case 'replaced': {
      // a newer copy of the app opened on this device (#445): a paused old copy lets go of the lock screen
      const byPage = typeof msg.byPage === 'string' ? msg.byPage : '?';
      releaseReplacedCopy(byPage, {
        // a Lab set plays without the store or an <audio>: reloading this copy would end it
        isPlaying: () => useAudioStore.getState().isPlaying || externalAudioOwner() === 'lab',
        audios: () => Array.from(document.querySelectorAll('audio')),
        mediaSession: 'mediaSession' in navigator ? navigator.mediaSession : null,
        log: (ev, data) => labLog(ev, data, 'warn'),
      });
      break;
    }

    case 'feedback_update':
    case 'feedback_refresh': {
      // A like/star changed elsewhere — either a single-song update from another
      // device or the server (feedback_update), or a coalesced bulk refresh after
      // a reconcile/sync (feedback_refresh). Dispatch a custom event so mounted
      // hearts invalidate their React Query feedback cache and refetch truth.
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('playback-feedback-update', {
          detail: msg.payload,
        }));
      }
      break;
    }
  }
}

/**
 * Main hook: call this once at the app level (e.g., in PlayerBar)
 */
export function usePlaybackSync(): void {
  const wsRef = useRef<WebSocket | null>(null);
  const deviceInfo = useMemo(() => getDeviceInfo(), []);

  // Track previous state values to detect actual changes
  const prevStateRef = useRef<{
    /** By reference: every edit makes a new list, also a new order or another list as long. */
    playlist: unknown;
    currentSongIndex: number;
    isPlaying: boolean;
    volume: number;
    isShuffled: boolean;
  } | null>(null);

  // Only signed in: on the sign-in page every request is refused, and the socket used to retry every 2 s
  const { data: session, refetch } = authClient.useSession();
  const userId = session?.user?.id;
  const askSessionRef = useRef(refetch);
  useEffect(() => { askSessionRef.current = refetch; });

  useEffect(() => {
    if (!userId) return;
    // Create debounced sync inside effect where ref access is valid
    const debouncedSync = createDebounced(() => {
      pushStateToServer();
      broadcastStateViaWS(wsRef.current);
    }, SYNC_DEBOUNCE_MS);

    const handleVisibilityChange = () => {
      if (document.hidden) {
        // Going to background — always flush pending debounced writes so queue
        // changes from a paused device are not lost.  Only push a fresh position
        // when actively playing (a paused device doesn't need to overwrite position).
        debouncedSync.flush();
        if (useAudioStore.getState().isPlaying) {
          pushStateToServer();
        }
      } else {
        // Coming back — the socket may have died while we were away (no close event
        // on iOS): reconnect it now rather than after the watchdog notices.
        (wsRef.current as ReconnectingWebSocket | null)?.revive?.();
        // Check for updates from other devices
        fetchAndReconcileState();
        // Also re-pull like/star state: it may have changed out-of-band (e.g.
        // unstarred in the Navidrome client) while the tab was hidden. See #139.
        refreshFeedbackCache();
      }
    };

    // 1. Register device
    registerDevice().catch(err => console.warn('[PlaybackSync] Device registration failed:', err));

    // 2. Connect WebSocket
    const wsUrl = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/playback`;
    const ws = createReconnectingWebSocket(wsUrl, {
      staleMs: SYNC_STALE_MS,
      onOpen: () => {
        console.log('[PlaybackSync] WebSocket connected');
        // Request state from other devices via WS
        ws.send(JSON.stringify({
          type: 'sync_request',
          deviceId: deviceInfo.deviceId,
          // which copy of the app this socket belongs to, for the server log only (#446)
          pageId: pageId(),
        }));
        // Music started before this socket was there, or while it was down: tell the others,
        // one of them may be playing too.
        if (unsent && useAudioStore.getState().isPlaying && !isReleasedCopy()) broadcastStateViaWS(ws);
        // Also fetch from DB in case no other device is online to respond
        fetchAndReconcileState();
        // A (re)connect can span an out-of-band star change we missed while
        // disconnected — re-pull feedback so hearts reflect truth. See #139.
        refreshFeedbackCache();
      },
      // Signed out from another device: the page asks, and then knows it too.
      onSignedOut: () => void askSessionRef.current?.(),
      onMessage: (event: MessageEvent) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'heartbeat_ack') return;
          handleIncomingMessage(msg, deviceInfo.deviceId);
        } catch (err) {
          console.warn('[PlaybackSync] Failed to parse WS message:', err);
        }
      },
    });
    wsRef.current = ws;
    _wsRef = ws;

    // 3. Fetch server state on mount
    fetchAndReconcileState();

    // 4. Subscribe to audio store changes — only sync when meaningful state changes
    // Initialize prevState so the first subscription fire (from Zustand rehydration)
    // doesn't look like a change and stamp a fresh timestamp that blocks server state
    const initialState = useAudioStore.getState();
    prevStateRef.current = {
      playlist: initialState.playlist,
      currentSongIndex: initialState.currentSongIndex,
      isPlaying: initialState.isPlaying,
      volume: initialState.volume,
      isShuffled: initialState.isShuffled,
    };

    const unsub = useAudioStore.subscribe((state, before) => {
      // Skip if we're applying state received from a remote device
      // to avoid ping-pong re-broadcasting. Still update prevState
      // so we don't detect a phantom change on the next real update.
      if (applyingRemoteState) {
        prevStateRef.current = {
          playlist: state.playlist,
          currentSongIndex: state.currentSongIndex,
          isPlaying: state.isPlaying,
          volume: state.volume,
          isShuffled: state.isShuffled,
        };
        return;
      }

      const prev = prevStateRef.current;
      if (!prev) return; // Not yet initialized
      const queueChanged = prev.playlist !== state.playlist
        || prev.currentSongIndex !== state.currentSongIndex
        || prev.isShuffled !== state.isShuffled;
      const playStateChanged = prev.isPlaying !== state.isPlaying;
      const volumeChanged = prev.volume !== state.volume;

      prevStateRef.current = {
        playlist: state.playlist,
        currentSongIndex: state.currentSongIndex,
        isPlaying: state.isPlaying,
        volume: state.volume,
        isShuffled: state.isShuffled,
      };

      // Another song, still with the last one's position: where the new one is, the player
      // only says a moment later. Saved like this, it opened there the next time.
      const songOf = (s: typeof state) => s.playlist[s.currentSongIndex]?.id;
      const songChanged = songOf(state) !== songOf(before);
      if (state.currentTime > 0 && state.currentTime === before.currentTime && songChanged) {
        useAudioStore.setState({ currentTime: 0 });
      }

      // Stamp per-field timestamps on change
      const tsUpdate: Record<string, string> = {};
      if (queueChanged) tsUpdate.queueUpdatedAt = stampAfter(state.queueUpdatedAt);
      // Play takes over from the device we follow; pause only ends our own play.
      if (playStateChanged) tsUpdate.playStateUpdatedAt = stampAfter(state.playStateUpdatedAt, state.isPlaying ? state.remoteDevice?.playStateUpdatedAt : null);
      // Started, stopped or went to another song here: the position is from now.
      if (playStateChanged || songChanged) tsUpdate.positionUpdatedAt = serverIso();
      if (Object.keys(tsUpdate).length > 0) {
        useAudioStore.setState(tsUpdate);
      }

      // Detect if the current song index changed (skip/next/prev) — these
      // should broadcast immediately so the remote active player switches
      // tracks without waiting for the 2s debounce. Queue edits and
      // shuffle changes are less time-sensitive and can stay debounced.
      const songIndexChanged = prev.currentSongIndex !== state.currentSongIndex;

      if (playStateChanged || songIndexChanged) {
        // Play state and song index changes broadcast immediately (no debounce)
        // so the remote device pauses/resumes/skips without perceptible delay.
        broadcastStateViaWS(wsRef.current);
        pushStateToServer();
      } else if (queueChanged || volumeChanged) {
        // Queue edits, shuffle, and volume changes use debounced sync
        // to avoid flooding the server with rapid updates.
        debouncedSync.trigger();
      }

      // Where the song is, while it plays here (paused: see placePicked).
      if (state.isPlaying && !songChanged && state.currentTime !== before.currentTime) {
        // A song that has just started goes to 0:00: it is being saved with the queue, or just was.
        const justStarted = state.currentTime <= JUMP_SEC && (placeSavedOf !== songOf(state) || Date.now() - placeSavedAt < JUMP_PAUSE_MS);
        if (Math.abs(state.currentTime - before.currentTime) > JUMP_SEC) { if (!justStarted) placeJumped(); }
        else if (Date.now() - placeSavedAt >= SAVE_PLACE_EVERY_MS) void savePlace();
      }
    });

    // 5. Visibility change handler
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // 6. Save state on tab/window close via sendBeacon (reliable during unload)
    const handleUnload = () => {
      debouncedSync.cancel();
      pushStateViaBeacon();
    };
    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);

    // 7. Heartbeat (WS keepalive + device registration refresh)
    const heartbeat = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'heartbeat',
          deviceId: deviceInfo.deviceId,
          pageId: pageId(),
        }));
      }
    }, HEARTBEAT_INTERVAL_MS);

    // 8. Device presence heartbeat — keep lastSeenAt fresh for device picker
    const deviceHeartbeat = setInterval(() => { registerDevice().catch(() => {}); }, 2 * 60 * 1000); // Every 2 minutes

    return () => {
      unsub();
      debouncedSync.cancel();
      if (placeTimer) { clearTimeout(placeTimer); placeTimer = null; }
      clearInterval(heartbeat);
      clearInterval(deviceHeartbeat);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('pagehide', handleUnload);
      ws.close();
      wsRef.current = null;
      _wsRef = null;
    };
  }, [deviceInfo, userId]);
}
