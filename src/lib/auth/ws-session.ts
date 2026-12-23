/**
 * WebSocket Session Validation
 *
 * Validates session tokens for WebSocket connections.
 * Uses better-auth's session validation.
 */

import { auth } from './auth';

interface UpgradeRequest {
  headers: { cookie?: string; [key: string]: string | undefined };
}

/**
 * What says who is asking: the iPhone app's token, else the browser's cookie. Never both: a token that
 * isn't good (any more) must not fall back on a cookie that came along. A browser can't send a token
 * here, `new WebSocket()` takes no headers.
 */
function credentials({ headers: { authorization, cookie } }: UpgradeRequest): Headers | null {
  if (authorization && /^bearer /i.test(authorization)) return new Headers({ authorization });
  return cookie ? new Headers({ cookie }) : null;
}

/**
 * Get user ID from HTTP request (for WebSocket upgrade)
 *
 * This validates the session token and returns the user ID.
 * Used by WebSocket handlers to authenticate connections.
 */
export async function getUserIdFromRequest(request: UpgradeRequest): Promise<string | null> {
  return (await getSessionFromRequest(request))?.user.id ?? null;
}

/**
 * Is the session this connection was made with still good? It is asked again while the connection lasts:
 * signing a device out has to end that too. True when that can't be told just now, so a hiccup of the
 * database doesn't throw everybody out.
 */
export async function isStillSignedIn(request: UpgradeRequest): Promise<boolean> {
  const headers = credentials(request);
  if (!headers) return false;
  try {
    // An open page isn't use: this must not keep its session alive.
    return !!(await auth.api.getSession({ headers, query: { disableRefresh: true } }))?.user?.id;
  } catch (err) {
    console.error('[WS Auth] Could not check the session again:', err);
    return true;
  }
}

/**
 * Get full session from HTTP request (for WebSocket upgrade)
 *
 * Returns the complete session object including user details.
 */
export async function getSessionFromRequest(
  request: UpgradeRequest,
): Promise<{ user: { id: string; name?: string; email?: string } } | null> {
  const headers = credentials(request);

  if (!headers) {
    return null;
  }

  try {
    const session = await auth.api.getSession({ headers });

    if (!session?.user?.id) {
      return null;
    }

    return {
      user: {
        id: session.user.id,
        name: session.user.name || undefined,
        email: session.user.email || undefined,
      },
    };
  } catch (err) {
    console.error('[WS Auth] Session validation error:', err);
    return null;
  }
}
