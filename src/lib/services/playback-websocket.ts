/**
 * Playback WebSocket Service
 *
 * Handles real-time playback state sync between devices.
 * Used for Spotify Connect-style jukebox functionality.
 */

import type { WebSocket, WebSocketServer } from 'ws';

// Connection registry by userId. One account's own devices only: a jukebox for guests (planned, see
// "LATER: a live jukebox" in mobile/ios-plugin/NativeAudioPlugin.swift) needs rooms besides this.
const connections = new Map<string, Set<WebSocket>>();

// Track last heartbeat per connection
const lastHeartbeat = new WeakMap<WebSocket, number>();

// Track which deviceId each ws represents (captured from first message carrying one)
const wsDeviceIds = new WeakMap<WebSocket, string>();

// Which copy of the app (page load) each ws belongs to, for the log only (#446). Copies of the app in
// one browser share a deviceId (#443), so the device alone can't say which page holds which socket.
const wsPageIds = new WeakMap<WebSocket, string>();
const pageTag = (ws: WebSocket) => {
  const page = wsPageIds.get(ws);
  return page ? ` page=${page}` : '';
};

// When the server first saw each copy of the app, per user + device (#445). Copies of the app in one
// browser share a deviceId; the newest copy is the one in use, and an older one left running holds
// the lock screen and fights the new one over play/pause. Pruned after a day.
const pageFirstSeen = new Map<string, number>();
const PAGE_SEEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Which sockets should be told they've been replaced when `ws` binds (#445): every open socket of the
 * same user and device from a copy first seen earlier, or `ws` itself when a newer copy is already open
 * (an old copy reconnecting after the new one opened). Sockets of the same copy never replace each other.
 */
export function replacedCopies(
  userSockets: Iterable<WebSocket>,
  ws: WebSocket,
  userId: string,
  ids: { device: (w: WebSocket) => string | undefined; page: (w: WebSocket) => string | undefined },
  firstSeen: Map<string, number> = pageFirstSeen,
  now = Date.now(),
): { socket: WebSocket; byPage: string }[] {
  const device = ids.device(ws);
  const page = ids.page(ws);
  if (!device || !page) return [];
  const key = (p: string) => `${userId}|${device}|${p}`;
  for (const [k, t] of firstSeen) if (now - t > PAGE_SEEN_TTL_MS) firstSeen.delete(k);
  if (!firstSeen.has(key(page))) firstSeen.set(key(page), now);
  const mine = firstSeen.get(key(page))!;
  const out: { socket: WebSocket; byPage: string }[] = [];
  let newest: string | null = null;
  let newestAt = mine;
  for (const other of userSockets) {
    if (other === ws || ids.device(other) !== device) continue;
    const otherPage = ids.page(other);
    if (!otherPage || otherPage === page) continue;
    const seen = firstSeen.get(key(otherPage)) ?? 0;
    if (seen < mine) out.push({ socket: other, byPage: page });
    else if (seen > newestAt) {
      newest = otherPage;
      newestAt = seen;
    }
  }
  if (newest) out.push({ socket: ws, byPage: newest });
  return out;
}

// Message types
interface PlaybackMessage {
  type: 'state_update' | 'transfer' | 'command' | 'sync_request' | 'heartbeat' | 'feedback_update' | 'feedback_refresh';
  payload?: Record<string, unknown>;
  deviceId: string;
  /** the sending page load's id (#446): logged, never used to route */
  pageId?: string;
}

interface PlaybackCommand {
  action: 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'volume' | 'shuffle';
  value?: string | number | boolean;
}

// Session lookup function (to be implemented with your auth)
type GetUserIdFromRequest = (request: import('http').IncomingMessage) => Promise<string | null>;

/** Whether the session a connection was made with is still good. */
export type IsStillSignedIn = (request: import('http').IncomingMessage) => Promise<boolean>;
/** Asked at a heartbeat (every 20 to 30 s), at most this often. */
const SESSION_CHECK_MS = 60_000;

// Optional DB hook to clear the active-device fields when a device disconnects.
// Returns `cleared: true` only if the disconnecting device was in fact the
// active player. `playStateUpdatedAt` is the new server timestamp used by the
// client-side conflict-resolution merge.
export type ClearActiveDevice = (
  userId: string,
  deviceId: string,
) => Promise<{ cleared: boolean; playStateUpdatedAt: string | null }>;

/**
 * Setup WebSocket handlers for playback sync
 */
export function setupPlaybackWebSocket(
  wss: WebSocketServer,
  getUserId: GetUserIdFromRequest,
  clearActiveDevice?: ClearActiveDevice,
  isStillSignedIn?: IsStillSignedIn,
) {
  // Expose a server-side broadcast entry point for API routes / services that
  // aren't part of this module's instance (see feedback-broadcast.ts for why
  // the globalThis indirection is required in production).
  globalThis.__aidjBroadcastToUser = (userId, message, logType) =>
    broadcastToAllDevices(userId, message, logType);

  // Heartbeat check - terminate dead connections
  const HEARTBEAT_TIMEOUT = 60000; // 60 seconds
  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    wss.clients.forEach((ws: WebSocket) => {
      const last = lastHeartbeat.get(ws) || 0;
      if (now - last > HEARTBEAT_TIMEOUT) {
        console.log(`[WS] Terminating dead connection${pageTag(ws)}`);
        ws.terminate();
      }
    });
  }, 30000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', async (ws: WebSocket, request: import('http').IncomingMessage) => {
    // The client can talk as soon as it is connected, before we know who it is. What it says first
    // after a reconnect ("I'm playing now") must not get lost: it is handled below.
    const early: Buffer[] = [];
    const keep = (data: Buffer) => { if (early.length < 20) early.push(data); };
    ws.on('message', keep);

    // Get user ID from session
    const userId = await getUserId(request);
    if (!userId) {
      ws.close(4001, 'Unauthorized');
      return;
    }
    if (ws.readyState > 1) return; // gone again meanwhile

    // Register connection
    if (!connections.has(userId)) {
      connections.set(userId, new Set());
    }
    connections.get(userId)!.add(ws);
    lastHeartbeat.set(ws, Date.now());

    // Signed out elsewhere, or its session ended: it hears and says nothing any more. On 2026-12-23 a
    // browser that had been signed out went on changing everybody's queue over its open connection.
    let checkedAt = Date.now();
    const checkSession = async () => {
      if (!isStillSignedIn || Date.now() - checkedAt < SESSION_CHECK_MS) return;
      checkedAt = Date.now();
      if (await isStillSignedIn(request)) return;
      console.log(`[WS] User ${userId} is signed out there, closing${pageTag(ws)}`);
      connections.get(userId)?.delete(ws);
      ws.close(4001, 'Unauthorized');
    };

    const deviceCount = connections.get(userId)!.size;
    console.log(`[WS] User ${userId} connected (${deviceCount} device${deviceCount > 1 ? 's' : ''})`);

    // Handle messages
    ws.on('message', async (data: Buffer) => {
      const raw = data.toString();
      try {
        const message: PlaybackMessage = JSON.parse(raw);

        // Update heartbeat on any message
        lastHeartbeat.set(ws, Date.now());

        // Capture the deviceId this ws represents so we can detect a stale
        // active-device entry when the connection closes.
        if (typeof message.pageId === 'string' && !wsPageIds.has(ws) && /^[a-z0-9]{1,12}$/i.test(message.pageId)) {
          wsPageIds.set(ws, message.pageId);
        }
        if (message.deviceId && !wsDeviceIds.has(ws)) {
          wsDeviceIds.set(ws, message.deviceId);
          console.log(`[WS RX] user=${userId} device=${message.deviceId}${pageTag(ws)} bound to socket (first message)`);
          // an older copy of the app on this device: tell it to let go of the lock screen (#445)
          for (const { socket, byPage } of replacedCopies(connections.get(userId) ?? [], ws, userId, { device: (w) => wsDeviceIds.get(w), page: (w) => wsPageIds.get(w) })) {
            if (socket.readyState !== 1) continue;
            socket.send(JSON.stringify({ type: 'replaced', byPage }));
            console.log(`[WS TX] type=replaced${pageTag(socket)} byPage=${byPage}`);
          }
        }

        // Compact RX summary so the transfer/command/state flow is traceable
        // in the log. Pulls only the fields that matter for diagnosis.
        const fromDevice = message.deviceId ?? '?';
        let summary = `type=${message.type} from=${fromDevice}${pageTag(ws)}`;
        if (message.type === 'transfer') {
          const p = message.payload as { targetDeviceId?: string; targetDeviceName?: string; play?: boolean } | undefined;
          summary += ` target=${p?.targetDeviceId ?? '?'} targetName=${JSON.stringify(p?.targetDeviceName ?? null)} play=${p?.play ?? '?'}`;
        } else if (message.type === 'command') {
          const p = message.payload as { action?: string; value?: unknown } | undefined;
          summary += ` action=${p?.action ?? '?'}` + (p?.value !== undefined ? ` value=${JSON.stringify(p.value)}` : '');
        } else if (message.type === 'state_update') {
          const p = message.payload as { isPlaying?: boolean; deviceId?: string; deviceName?: string; currentIndex?: number; playStateUpdatedAt?: string } | undefined;
          summary += ` isPlaying=${p?.isPlaying ?? '?'} senderName=${JSON.stringify(p?.deviceName ?? null)} idx=${p?.currentIndex ?? '?'}`;
        }
        if (message.type !== 'heartbeat') {
          console.log(`[WS RX] ${summary}`);
        }

        switch (message.type) {
          case 'state_update':
            // Broadcast state to other devices of this user
            broadcastToUser(userId, ws, {
              type: 'state',
              payload: message.payload,
            }, 'state');
            break;

          case 'command':
            // Forward transport commands (play/pause/next/prev/seek/volume) to ALL
            // devices including the sender. Sent by sendRemoteCommand() when a
            // non-playing device triggers a control action. The receiving handler
            // only executes on the device with isPlaying === true.
            broadcastToAllDevices(userId, {
              type: 'remote_command',
              payload: message.payload as PlaybackCommand,
              fromDevice: message.deviceId,
            }, 'remote_command');
            break;

          case 'transfer':
            // Notify all devices about transfer
            broadcastToAllDevices(userId, {
              type: 'transfer',
              payload: message.payload,
            }, 'transfer');
            break;

          case 'sync_request':
            // Request current state from other devices
            broadcastToUser(userId, ws, {
              type: 'sync_request',
              requestingDevice: message.deviceId,
            }, 'sync_request');
            break;

          case 'feedback_update':
            // Broadcast feedback changes (like/unlike) to other devices
            broadcastToUser(userId, ws, {
              type: 'feedback_update',
              payload: message.payload,
            }, 'feedback_update');
            break;

          case 'heartbeat':
            // Already updated lastHeartbeat, just acknowledge
            ws.send(JSON.stringify({ type: 'heartbeat_ack' }));
            await checkSession();
            break;

          default:
            // Surface unknown message types — silently dropped messages are
            // a common cause of "I sent X but the other device didn't react."
            console.warn(`[WS RX] ⚠️ unknown message type — dropped: ${JSON.stringify(message).slice(0, 200)}`);
        }
      } catch (err) {
        // Include the raw payload (truncated) so we can see what failed to parse.
        console.error(`[WS] ⚠️ Message error: ${(err as Error).message} — raw=${raw.slice(0, 200)}`);
      }
    });

    ws.on('close', async () => {
      connections.get(userId)?.delete(ws);
      const remaining = connections.get(userId)?.size || 0;
      console.log(`[WS] User ${userId} disconnected${pageTag(ws)} (${remaining} remaining)`);

      // If the closing device was the active player, clear server-side state
      // so other devices drop out of remote-control mode with a dead target.
      // Not when the same page already has a newer connection: its network changed, and it plays on.
      const deviceId = wsDeviceIds.get(ws);
      const page = wsPageIds.get(ws);
      const stillHere = !!page && [...(connections.get(userId) ?? [])].some((other) => wsPageIds.get(other) === page && wsDeviceIds.get(other) === deviceId);
      if (deviceId && !stillHere && clearActiveDevice) {
        try {
          const { cleared, playStateUpdatedAt } = await clearActiveDevice(userId, deviceId);
          if (cleared && playStateUpdatedAt) {
            console.log(`[WS] Cleared stale active device for user ${userId} (was ${deviceId})`);
            // Notify remaining devices so their remoteDevice indicator flips off.
            broadcastToAllDevices(userId, {
              type: 'state',
              payload: {
                isPlaying: false,
                deviceId: null,
                deviceName: null,
                playStateUpdatedAt,
              },
            }, 'state-cleared-on-disconnect');
          }
        } catch (err) {
          console.error('[WS] Error clearing active device on disconnect:', err);
        }
      }

      if (remaining === 0) {
        connections.delete(userId);
      }
    });

    ws.on('error', (err) => {
      console.error(`[WS] Error for user ${userId}:`, err);
    });

    ws.off('message', keep);
    early.forEach((data) => ws.emit('message', data, false));
  });
}

/**
 * Broadcast to all devices of a user except the sender. `typeForLog` is the
 * outgoing message's `type` field, used only for diagnostic logging.
 */
function broadcastToUser(userId: string, sender: WebSocket, message: Record<string, unknown>, typeForLog: string) {
  const userConnections = connections.get(userId);
  if (!userConnections) return;

  const data = JSON.stringify(message);
  let sent = 0;
  let skippedClosed = 0;

  for (const ws of userConnections) {
    if (ws !== sender) {
      if (ws.readyState === 1) {
        ws.send(data);
        sent++;
      } else {
        skippedClosed++;
      }
    }
  }

  const skipNote = skippedClosed > 0 ? ` (skipped ${skippedClosed} closed)` : '';
  console.log(`[WS TX] type=${typeForLog} to=${sent} device(s) (excluding sender)${skipNote}`);
}

/**
 * Broadcast to all devices of a user including sender. `typeForLog` is the
 * outgoing message's `type` field, used only for diagnostic logging.
 */
function broadcastToAllDevices(userId: string, message: Record<string, unknown>, typeForLog: string) {
  const userConnections = connections.get(userId);
  if (!userConnections) {
    console.warn(`[WS TX] ⚠️ type=${typeForLog} dropped — no connections for user ${userId}`);
    return;
  }

  const data = JSON.stringify(message);
  let sent = 0;
  let skippedClosed = 0;

  for (const ws of userConnections) {
    if (ws.readyState === 1) {
      ws.send(data);
      sent++;
    } else {
      skippedClosed++;
    }
  }

  const skipNote = skippedClosed > 0 ? ` (skipped ${skippedClosed} closed)` : '';
  console.log(`[WS TX] type=${typeForLog} to=ALL ${sent} device(s)${skipNote}`);
}

/**
 * Get count of connected devices for a user
 */
export function getConnectedDeviceCount(userId: string): number {
  return connections.get(userId)?.size || 0;
}

/**
 * Check if a user has any connected devices
 */
export function hasConnectedDevices(userId: string): boolean {
  const userConnections = connections.get(userId);
  return userConnections ? userConnections.size > 0 : false;
}
