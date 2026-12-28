/**
 * Sign-in for the iPhone app (#552): a token in the Keychain instead of the page's cookie, so the player,
 * CarPlay, Siri and widgets work without a loaded page. The token is the signed value of the session
 * cookie, so app and page share one session row: signing out, revoking or banning ends it for both.
 *
 * Better Auth's bearer plugin does the work. Two things here differ from the stock plugin:
 * - It answers everything that sets the cookie with the token in a header a script can read. The cookie is
 *   httpOnly so that a script can't carry it off, so only the app gets that header.
 * - Sessions last a day: a phone in a drawer, or CarPlay after a weekend, would be signed out. The app's
 *   last 90 days from their last use. A browser's stay at a day.
 */
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { getSessionCookie } from "better-auth/cookies";
import { bearer } from "better-auth/plugins";

/** The app says who it is with `X-AIDJ-Client: ios` (AIDJSession.swift). */
export const APP_HEADER = "x-aidj-client";
export const APP_SESSION_DAYS = 90;

/**
 * From the app itself, not from a page? A script can send our header too, but browsers add Origin
 * (anything but a GET) and Sec-Fetch-* themselves, and a script can't take those off.
 */
export function isAppRequest(headers: Headers | undefined): boolean {
  return (
    headers?.get(APP_HEADER) === "ios" &&
    !["origin", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"].some((name) => headers.has(name))
  );
}

/**
 * May the answer carry the token? Only to the app, and never when the session cookie came along: the app
 * doesn't send that one, and two kinds of pages would pass above. An old Safari has no Sec-Fetch-* on a
 * GET, and inside the app a script can send requests through Capacitor's HTTP plugin.
 */
export function mayGetToken(headers: Headers | undefined): boolean {
  return isAppRequest(headers) && !getSessionCookie(headers!);
}

/**
 * The bearer plugin, for signed tokens only: the bare session token is no secret, it's in the answer of
 * every sign-in, in the list of devices and in the database.
 * Goes after twoFactor(), which takes back the cookie of the password step: before it, that step would
 * already hand out a token.
 */
export const appBearer = () => {
  const plugin = bearer({ requireSignature: true });
  return {
    ...plugin,
    hooks: {
      ...plugin.hooks,
      after: plugin.hooks.after.map((hook) => ({
        ...hook,
        // the request as it came: the hook that reads the token adds a cookie to ctx.headers
        matcher: (ctx: Parameters<typeof hook.matcher>[0]) => mayGetToken(ctx.request?.headers) && hook.matcher(ctx),
      })),
    },
  };
};

/**
 * Better Auth extends a session to the configured day whatever its row says, and only once less than that
 * is left, so a long date written once isn't "90 days from the last use". Hence this step after it, by the
 * same rule: when `updateAge` (an hour) has passed since the last time.
 */
export const appSession = () =>
  ({
    id: "aidj-app-session",
    hooks: {
      after: [
        {
          matcher: (ctx) => isAppRequest(ctx.request?.headers ?? ctx.headers),
          handler: createAuthMiddleware(async (ctx) => {
            const session = (ctx.context.newSession ?? ctx.context.session)?.session;
            if (!session || session.impersonatedBy) return; // an admin looking in stays a short visit
            const now = Date.now();
            const expiresAt = new Date(now + APP_SESSION_DAYS * 24 * 60 * 60 * 1000);
            const sinceLast = expiresAt.getTime() - new Date(session.expiresAt).getTime();
            if (sinceLast < ctx.context.sessionConfig.updateAge * 1000) return;
            try {
              // no row (revoked meanwhile): nothing is written, so this can't bring one back
              const row = await ctx.context.internalAdapter.updateSession(session.token, { expiresAt, updatedAt: new Date(now) });
              if (!row) return;
            } catch (err) {
              ctx.context.logger.error("App session not extended", err); // it still has its day
              return;
            }
            const answer = ctx.context.returned as { session?: object } | null | undefined;
            if (ctx.path === "/get-session" && answer?.session) {
              return ctx.json({ ...answer, session: { ...answer.session, expiresAt } });
            }
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
