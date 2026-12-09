/**
 * Old page addresses that no longer have a route: bookmarks, home-screen history and shared links
 * still ask for them and got a 404. server.ts answers them with a redirect before the app sees them.
 */

/** /settings/<name> was a page per section; sections are tabs of /settings now (?tab=, mapped by the page). */
const SETTINGS_SECTIONS = new Set([
  'profile', 'appearance', 'general', 'notifications', 'layout', 'services', 'playback',
  'recommendations', 'security', 'ai-dj', 'cover-art', 'album-art',
]);

const MOVED: Record<string, string> = {
  '/library': '/library/artists',
  '/discover': '/dashboard/discover',
  '/dashboard/recommendations': '/dashboard',
};

/** Where an old address now lives, keeping its query; null when the path is current. */
export function legacyRedirect(pathname: string, search = ''): string | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  const settings = /^\/settings\/([a-z-]+)$/.exec(path);
  if (settings && SETTINGS_SECTIONS.has(settings[1])) {
    const q = new URLSearchParams(search);
    q.set('tab', settings[1]);
    return `/settings?${q.toString()}`;
  }
  const to = MOVED[path];
  return to ? to + search : null;
}
