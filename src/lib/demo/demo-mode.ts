/**
 * Public demo mode (VITE_DEMO_MODE=true): a one-tap guest account per visitor, a small library of
 * freely licensed music, and everything that reaches outside the demo (downloads, imports, house
 * speakers, admin, account changes, the LLM features) switched off at the server.
 *
 * Each visitor gets their own throwaway account rather than one shared login: a shared account
 * would share one live player across every visitor (cross-device sync is per user) and let
 * anyone rename it or change its password. Guest accounts are deleted after GUEST_TTL_MS.
 *
 * Safe to import on the client and the server. The flag is read from import.meta.env (inlined by
 * Vite in both bundles) and, for server.ts, which runs outside Vite, from process.env.
 */

export const GUEST_EMAIL_DOMAIN = 'guest.aidj-demo.invalid';
export const GUEST_TTL_MS = 24 * 60 * 60 * 1000;

export function isDemoMode(): boolean {
  const fromVite = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEMO_MODE;
  const fromNode = typeof process !== 'undefined' ? process.env?.VITE_DEMO_MODE : undefined;
  return (fromVite ?? fromNode) === 'true';
}

export const isGuestEmail = (email: string | null | undefined) =>
  !!email && email.toLowerCase().endsWith(`@${GUEST_EMAIL_DOMAIN}`);

/** API paths (and everything below them) that do nothing useful, or anything risky, in the demo. */
const BLOCKED_API = [
  // downloads and anything that writes to the music library or the outside world
  '/api/lidarr',
  '/api/metube',
  '/api/downloads',
  '/api/aurral/downloads',
  '/api/playlists/import',
  '/api/dj/known-transitions/import',
  '/api/library-reconciliation',
  '/api/speakers',
  // admin and diagnostics
  '/api/admin',
  '/api/debug',
  '/api/debug-library',
  // LLM features (the demo runs no language model)
  '/api/music-identity',
  '/api/library-profile/analyze',
  // accounts: guests are created only by /api/demo/guest and cannot be changed
  '/api/auth/register',
  '/api/auth/sign-up',
  '/api/auth/sign-in/social',
  '/api/auth/link-social',
  '/api/auth/update-user',
  '/api/auth/change-email',
  '/api/auth/change-password',
  '/api/auth/set-password',
  '/api/auth/delete-user',
  '/api/auth/forget-password',
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
  '/api/auth/two-factor',
  '/api/auth/admin',
  '/api/profile/update',
];

/** Pages that only lead to blocked features: sent back to the dashboard. */
const BLOCKED_PAGES = ['/admin', '/downloads', '/settings/services', '/signup', '/forgot-password', '/reset-password'];

/**
 * Normalise the way the router will see the path, so an encoded or doubled slash can't step
 * around a prefix: percent-decoding, repeated slashes, dot segments, case, trailing slash.
 */
export function normalisePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const collapsed = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const resolved = new URL(collapsed.startsWith('/') ? collapsed : `/${collapsed}`, 'http://demo.invalid').pathname;
  return resolved.toLowerCase().replace(/\/+$/, '') || '/';
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

export type DemoBlock = { kind: 'api' | 'page'; path: string };

/** Whether a request is off-limits in the demo; null when it may go through. */
export function demoBlock(pathname: string): DemoBlock | null {
  const path = normalisePath(pathname);
  if (path === null) return { kind: 'api', path: pathname };
  if (BLOCKED_API.some((p) => under(path, p))) return { kind: 'api', path };
  if (BLOCKED_PAGES.some((p) => under(path, p))) return { kind: 'page', path };
  return null;
}
