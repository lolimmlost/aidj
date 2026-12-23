/**
 * Reconnecting WebSocket Utility
 *
 * Creates a WebSocket connection with automatic reconnection
 * using exponential backoff with jitter.
 */

export interface ReconnectingWSOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  onOpen?: () => void;
  onClose?: () => void;
  /** The server doesn't take our session (any more). It isn't tried again. */
  onSignedOut?: () => void;
  onError?: (error: Event) => void;
  onMessage?: (event: MessageEvent) => void;
  /**
   * Reconnect when an open socket has heard nothing for this long. iOS can kill a
   * suspended app's connection without a close event: the socket still says OPEN and
   * every message, both ways, is lost. Needs the server to answer something regularly
   * (the playback server acks each heartbeat). Off when unset.
   */
  staleMs?: number;
}

/** A reconnecting socket; `revive()` reconnects now if it's dead, silent or gave up. */
export type ReconnectingWebSocket = WebSocket & { revive: () => void };

/** close code the playback server sends a socket it can't tie to a session (server.ts / vite-ws-plugin) */
export const WS_UNAUTHORIZED = 4001;
/** how long a connection must stay open before it counts as a success and the backoff starts over */
const STABLE_MS = 5000;

/**
 * Create a WebSocket with automatic reconnection
 *
 * Returns a proxy WebSocket that maintains connection state
 * across reconnections. The underlying WebSocket may be
 * replaced on reconnect, but the API remains stable.
 */
export function createReconnectingWebSocket(
  url: string,
  options: ReconnectingWSOptions = {}
): ReconnectingWebSocket {
  const {
    maxRetries = 10,
    retryDelayMs = 1000,
    maxRetryDelayMs = 30000,
    onOpen,
    onClose,
    onSignedOut,
    onError,
    onMessage,
    staleMs,
  } = options;

  let ws: WebSocket | null = null;
  let retryCount = 0;
  let retryTimeout: ReturnType<typeof setTimeout> | null = null;
  // the retry count resets once a connection has stayed open a while, not the moment it opens: a server
  // that accepts and then closes straight away would otherwise be retried every second forever
  let stableTimer: ReturnType<typeof setTimeout> | null = null;
  let isDestroyed = false;
  let lastHeardAt = Date.now();
  const messageQueue: string[] = [];

  // Limit queue size to prevent memory issues during long disconnects
  const MAX_QUEUE_SIZE = 100;

  const connect = () => {
    if (isDestroyed) return;

    try {
      ws = new WebSocket(url);
    } catch (err) {
      console.error('[WS] Failed to create WebSocket:', err);
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      lastHeardAt = Date.now();
      if (stableTimer) clearTimeout(stableTimer);
      stableTimer = setTimeout(() => {
        retryCount = 0;
      }, STABLE_MS);

      // Flush any queued messages
      while (messageQueue.length > 0) {
        const msg = messageQueue.shift();
        if (msg && ws?.readyState === WebSocket.OPEN) {
          ws.send(msg);
        }
      }

      onOpen?.();
    };

    ws.onclose = (event) => {
      if (stableTimer) clearTimeout(stableTimer);
      stableTimer = null;
      onClose?.();

      if (isDestroyed) return;

      // Don't reconnect on normal closure (code 1000)
      if (event.code === 1000) {
        console.log('[WS] Normal closure, not reconnecting');
        return;
      }
      // Not signed in: retrying can't help (it hammered the server from the sign-in page every 2 s)
      if (event.code === WS_UNAUTHORIZED) {
        console.log('[WS] Not signed in, not reconnecting');
        onSignedOut?.();
        return;
      }

      scheduleReconnect();
    };

    ws.onerror = (event) => {
      console.error('[WS] Error:', event);
      onError?.(event);
    };

    ws.onmessage = (event) => {
      lastHeardAt = Date.now();
      onMessage?.(event);
    };
  };

  /** Drop the current socket without its close handler scheduling a second reconnect. */
  const restart = (why: string) => {
    if (isDestroyed) return;
    console.log(`[WS] ${why}: reconnecting now`);
    if (retryTimeout) { clearTimeout(retryTimeout); retryTimeout = null; }
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    const old = ws;
    ws = null;
    if (old) {
      old.onopen = null; old.onclose = null; old.onerror = null; old.onmessage = null;
      try { old.close(4000, why); } catch { /* already gone */ }
    }
    retryCount = 0;
    connect();
  };

  const silentFor = () => Date.now() - lastHeardAt;

  // Watchdog: a socket that is "open" but silent is dead. Timers stop while the app is
  // suspended, so the first tick after it wakes catches a socket that died meanwhile.
  const watchdog = staleMs
    ? setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN && silentFor() > staleMs) {
          restart(`silent for ${Math.round(silentFor() / 1000)}s`);
        }
      }, Math.min(10000, staleMs))
    : null;

  /** Back in front (app foreground, device picker): reconnect now unless it's healthy. */
  const revive = () => {
    if (isDestroyed) return;
    const state = ws?.readyState;
    if (state === WebSocket.CONNECTING) return;
    if (state === WebSocket.OPEN && !(staleMs && silentFor() > staleMs / 2)) return;
    restart(state === WebSocket.OPEN ? `silent for ${Math.round(silentFor() / 1000)}s` : 'not connected');
  };

  const scheduleReconnect = () => {
    if (isDestroyed || retryCount >= maxRetries) {
      if (retryCount >= maxRetries) {
        console.error('[WS] Max retries exceeded, giving up');
      }
      return;
    }

    // Exponential backoff with jitter
    const baseDelay = retryDelayMs * Math.pow(2, retryCount);
    const jitter = Math.random() * 1000;
    const delay = Math.min(baseDelay + jitter, maxRetryDelayMs);

    retryCount++;
    console.log(`[WS] Reconnecting in ${Math.round(delay)}ms (attempt ${retryCount}/${maxRetries})`);

    retryTimeout = setTimeout(connect, delay);
  };

  // Initial connection
  connect();

  // Return a proxy that wraps the WebSocket
  // This allows the underlying connection to be replaced on reconnect
  // while maintaining a stable API for the caller
  return new Proxy({} as ReconnectingWebSocket, {
    get(_, prop: keyof WebSocket | 'send' | 'close' | 'readyState' | 'revive') {
      if (prop === 'revive') return revive;
      if (prop === 'close') {
        return () => {
          isDestroyed = true;
          if (watchdog) clearInterval(watchdog);
          if (retryTimeout) clearTimeout(retryTimeout);
          if (stableTimer) clearTimeout(stableTimer);
          ws?.close(1000, 'Client closed');
        };
      }

      if (prop === 'send') {
        return (data: string) => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(data);
          } else {
            // Queue messages while disconnected (with size limit)
            if (messageQueue.length < MAX_QUEUE_SIZE) {
              messageQueue.push(data);
            } else {
              // Drop oldest message to make room
              messageQueue.shift();
              messageQueue.push(data);
              console.warn('[WS] Message queue full, dropping oldest message');
            }
          }
        };
      }

      if (prop === 'readyState') {
        return ws?.readyState ?? WebSocket.CLOSED;
      }

      // Forward other properties to the underlying WebSocket
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic proxy forwarding requires any
      return ws ? (ws as unknown as Record<string, any>)[prop as string] : undefined;
    },
  });
}
