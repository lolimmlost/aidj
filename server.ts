/**
 * Production Server Entry with WebSocket Support
 *
 * This server wraps the TanStack Start handler and adds
 * WebSocket support for playback sync (Spotify Connect-style).
 *
 * Usage:
 *   npm run build
 *   npm start  (or: npx tsx --import ./instrument.server.mjs server.ts)
 */

// Sentry before anything else (#607). `--import ./instrument.server.mjs` loads it earlier, which
// tracing needs; this import is the fallback when the flag is missing, and a no-op otherwise
// (the module is only evaluated once).
import './instrument.server.mjs';
import { createServer } from 'http';
import { join } from 'path';
import { WebSocketServer } from 'ws';
import { toNodeHandler } from 'srvx/node';
import sirv from 'sirv';
import { setupPlaybackWebSocket } from './src/lib/services/playback-websocket';
import { getUserIdFromRequest, isStillSignedIn } from './src/lib/auth/ws-session';
import { clearActiveDeviceIfMatches } from './src/lib/auth/ws-playback-ops';
import { db } from './src/lib/db';
import { user } from './src/lib/db/schema';
import { eq, asc } from 'drizzle-orm';
import { initializeReconciliation } from './src/lib/services/library-reconciliation';
import { sweepStaleJobs } from './src/lib/services/stale-job-sweep';
import { logPageRequest } from './src/lib/services/page-request-log';
import { legacyRedirect } from './src/lib/utils/legacy-redirects';
import { demoBlock, isDemoMode } from './src/lib/demo/demo-mode';
import { legacyRedirect } from './src/lib/utils/legacy-redirects';

const DEMO = isDemoMode();

/** Public demo: answer requests for switched-off features here, before they reach the app. */
function refuseInDemo(req: import('http').IncomingMessage, res: import('http').ServerResponse): boolean {
  let pathname: string;
  try {
    pathname = new URL(req.url || '/', 'http://demo.invalid').pathname;
  } catch {
    pathname = '/';
  }
  const block = demoBlock(pathname);
  if (!block) return false;
  if (block.kind === 'page') {
    res.writeHead(302, { Location: '/dashboard' });
    res.end();
  } else {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not available in the demo' }));
  }
  return true;
}

/** Old page addresses (bookmarks, history) answered with a redirect instead of a 404. */
function redirectLegacy(req: import('http').IncomingMessage, res: import('http').ServerResponse): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let url: URL;
  try {
    url = new URL(req.url || '/', 'http://app.invalid');
  } catch {
    return false;
  }
  const to = legacyRedirect(url.pathname, url.search);
  if (!to) return false;
  res.writeHead(302, { Location: to });
  res.end();
  return true;
}

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';

/**
 * Bootstrap server-lifetime background jobs. This is the ONLY prod boot hook —
 * `vite-ws-plugin.ts` is dev-only, so without this the reconciliation scheduler
 * is never initialized on prod and its 6-hour timer is never armed.
 *
 * Reconciliation is a single-user singleton, so we run it for the owner: the
 * `RECONCILIATION_USER_ID` env override, else the earliest `admin` user, else
 * the earliest user. Failures never block server startup.
 *
 * It also sweeps download/import jobs left at `processing` by a restart (#423).
 */
async function bootstrapBackgroundJobs() {
  if (DEMO) {
    // no library reconciliation (the demo library never changes); expire guest accounts instead
    const { startGuestCleanup } = await import('./src/lib/demo/guest-accounts');
    startGuestCleanup();
    console.log('[Server] Demo mode: guest cleanup scheduled, reconciliation off');
    return;
  }
  // Jobs run in this process, so a restart kills any that were running and
  // leaves their rows at `processing`. Mark old ones failed (#423).
  try {
    const swept = await sweepStaleJobs(db);
    console.log(
      `[Server] Stale job sweep: ${swept.downloadJobs} download and ${swept.importJobs} import jobs marked failed (processing since before ${swept.cutoff.toISOString()})`,
    );
  } catch (err) {
    console.error('[Server] Stale job sweep failed:', err);
  }

  try {
    let userId: string | undefined = process.env.RECONCILIATION_USER_ID?.trim() || undefined;

    if (!userId) {
      const admins = await db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.role, 'admin'))
        .orderBy(asc(user.createdAt))
        .limit(1);
      userId = admins[0]?.id;
    }
    if (!userId) {
      const anyUser = await db
        .select({ id: user.id })
        .from(user)
        .orderBy(asc(user.createdAt))
        .limit(1);
      userId = anyUser[0]?.id;
    }
    if (!userId) {
      console.warn('[Server] No user found — skipping library reconciliation bootstrap');
      return;
    }

    await initializeReconciliation(userId);
    console.log(`[Server] Library reconciliation bootstrapped for user ${userId}`);
  } catch (err) {
    console.error('[Server] Failed to bootstrap background jobs:', err);
  }
}

async function start() {
  // Import the built handler and convert to a proper Node handler
  // srvx/node's toNodeHandler correctly handles Set-Cookie splitting,
  // streaming responses, and lazy Request body conversion.
  let handler: (req: import('http').IncomingMessage, res: import('http').ServerResponse) => void;

  try {
    // Serve static assets from dist/client/ (CSS, JS, images, etc.)
    const serve = sirv(join(import.meta.dirname, 'dist/client'), {
      immutable: true,
      maxAge: 31536000, // 1 year for hashed assets
    });

    const mod = await import('./dist/server/server.js');
    const fetchHandler = mod.default?.fetch || mod.default;
    const ssrHandler = toNodeHandler(fetchHandler);

    // Static files first, then SSR/API handler
    handler = (req, res) => {
      // every HTML page request in the log, so a launch stuck on a white screen shows (#446)
      logPageRequest(req, res);
      if (DEMO && refuseInDemo(req, res)) return;
      if (redirectLegacy(req, res)) return;
      serve(req, res, () => ssrHandler(req, res));
    };
    console.log('[Server] Loaded handler from dist/server/server.js');
  } catch (err) {
    console.error('[Server] Failed to load handler:', err);
    console.error('[Server] Make sure to run `npm run build` first');
    process.exit(1);
  }

  // Create HTTP server
  const server = createServer(handler);

  // Create WebSocket server
  const wss = new WebSocketServer({ noServer: true });

  // Setup playback WebSocket handlers
  setupPlaybackWebSocket(wss, getUserIdFromRequest, clearActiveDeviceIfMatches, isStillSignedIn);

  // Handle upgrade requests
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '', `http://${request.headers.host}`);

    if (url.pathname === '/ws/playback') {
      console.log('[WS] Upgrade request for /ws/playback');

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else {
      // Reject unknown WebSocket paths
      socket.destroy();
    }
  });

  // Start server
  server.listen(PORT, HOST, () => {
    console.log(`[Server] Listening on http://${HOST}:${PORT}`);
    console.log(`[Server] WebSocket available at ws://${HOST}:${PORT}/ws/playback`);
    // Fire-and-forget: never let background bootstrap block/kill the listener.
    void bootstrapBackgroundJobs();
  });

  // Graceful shutdown
  const shutdown = () => {
    console.log('[Server] Shutting down...');
    wss.close(() => {
      console.log('[Server] WebSocket server closed');
    });
    server.close(() => {
      console.log('[Server] HTTP server closed');
      process.exit(0);
    });

    // Force exit after 10 seconds
    setTimeout(() => {
      console.error('[Server] Force exit after timeout');
      process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error('[Server] Failed to start:', err);
  process.exit(1);
});
