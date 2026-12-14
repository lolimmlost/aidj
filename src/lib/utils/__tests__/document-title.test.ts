import { describe, expect, it } from 'vitest';
import { buildDocumentTitle, getRouteTitle, searchPageTitle } from '../document-title';

describe('getRouteTitle', () => {
  it.each([
    ['/dashboard', 'Home'],
    ['/dashboard/', 'Home'],
    ['/dashboard/discover', 'Discover'],
    ['/dashboard/discovery-analytics', 'Discovery Analytics'],
    ['/dashboard/analytics', 'Analytics'],
    ['/library/artists', 'Artists'],
    ['/library/artists/ar1', 'Artist'],
    ['/library/artists/ar1/albums/al1', 'Album'],
    ['/playlists', 'Playlists'],
    ['/playlists/pl1', 'Playlist'],
    ['/playlists/join/abc', 'Join Playlist'],
    ['/playlists/liked-songs', 'Liked Songs'],
    ['/settings', 'Settings'],
    ['/settings/playback', 'Playback · Settings'],
    ['/tasks', 'Tasks'],
  ])('%s → %s', (path, title) => {
    expect(getRouteTitle(path)).toBe(title);
  });

  it('returns null for the landing page and unknown routes', () => {
    expect(getRouteTitle('/')).toBeNull();
    expect(getRouteTitle('/nope')).toBeNull();
  });
});

describe('buildDocumentTitle', () => {
  it('uses "<Page> · AIDJ" when nothing is playing', () => {
    expect(buildDocumentTitle('/playlists')).toBe('Playlists · AIDJ');
    expect(buildDocumentTitle('/', null)).toBe('AIDJ');
  });

  it('shows the playing track and artist', () => {
    expect(buildDocumentTitle('/playlists', { name: 'Song', artist: 'Band' })).toBe('▶ Song · Band');
  });

  it('prefers title over name and tolerates a missing artist', () => {
    expect(buildDocumentTitle('/x', { name: 'file-name', title: 'Real Title' })).toBe('▶ Real Title');
  });

  it('prefers a page-supplied name over the route label', () => {
    expect(buildDocumentTitle('/playlists/p1', null, 'Road Trip')).toBe('Road Trip · AIDJ');
    expect(buildDocumentTitle('/playlists/p1', null, '  ')).toBe('Playlist · AIDJ');
  });

  it('still shows the playing track over a page name', () => {
    expect(buildDocumentTitle('/playlists/p1', { name: 'Song', artist: 'Band' }, 'Road Trip')).toBe('▶ Song · Band');
  });

  it('falls back to the page title when the track has no name', () => {
    expect(buildDocumentTitle('/tasks', { name: '' })).toBe('Tasks · AIDJ');
  });
});

describe('searchPageTitle', () => {
  it('quotes the query', () => {
    expect(searchPageTitle('radiohead')).toBe('"radiohead" · Search');
    expect(searchPageTitle('  radiohead ')).toBe('"radiohead" · Search');
  });

  it('is plain "Search" with no query', () => {
    expect(searchPageTitle('')).toBe('Search');
    expect(searchPageTitle('   ')).toBe('Search');
    expect(searchPageTitle(undefined)).toBe('Search');
  });

  it('builds the full tab title', () => {
    expect(buildDocumentTitle('/library/search', null, searchPageTitle('radiohead'))).toBe('"radiohead" · Search · AIDJ');
  });
});

/**
 * Page route files that are allowed to have no tab title, with the reason.
 * Keys are paths under src/routes, as import.meta.glob lists them.
 */
const EXCLUDED: Record<string, string> = {
  '/src/routes/__root.tsx': 'root layout, not a page',
  '/src/routes/(auth)/route.tsx': 'layout for the sign-in pages',
  '/src/routes/index.tsx': 'landing page keeps the bare app name',
};

/** "/src/routes/music-identity/share.$token.tsx" → "/music-identity/share/x" */
function routeFileToPath(file: string): string {
  const segments = file
    .replace(/^\/src\/routes\//, '')
    .replace(/\.tsx$/, '')
    .split('/')
    .flatMap((segment) => segment.split('.')) // flat-file routes: share.$token
    .filter((segment) => !/^\(.+\)$/.test(segment)) // pathless groups: (auth)
    .filter((segment) => segment !== 'index' && segment !== 'route')
    .map((segment) => (segment.startsWith('$') ? 'x' : segment));
  return `/${segments.join('/')}`;
}

describe('every page route has a tab title (#302)', () => {
  const routeFiles = Object.keys(import.meta.glob('/src/routes/**/*.tsx')).filter(
    (file) => !file.startsWith('/src/routes/api/') && !file.includes('/__tests__/'),
  );

  it('finds the route files', () => {
    expect(routeFiles.length).toBeGreaterThan(20);
    expect(routeFiles).toContain('/src/routes/library/search.tsx');
  });

  it('maps file names to paths', () => {
    expect(routeFileToPath('/src/routes/music-identity/share.$token.tsx')).toBe('/music-identity/share/x');
    expect(routeFileToPath('/src/routes/(auth)/two-factor.tsx')).toBe('/two-factor');
    expect(routeFileToPath('/src/routes/dashboard/route.tsx')).toBe('/dashboard');
  });

  it('lists no excluded file that no longer exists', () => {
    for (const file of Object.keys(EXCLUDED)) expect(routeFiles).toContain(file);
  });

  it.each(routeFiles.filter((file) => !(file in EXCLUDED)))('%s', (file) => {
    const path = routeFileToPath(file);
    expect(getRouteTitle(path), `${file} (${path}) has no entry in ROUTE_TITLES; add one, or add the file to EXCLUDED`).not.toBeNull();
  });

  it.each([
    ['/playlists/recent', 'Recently Added'],
    ['/dj/lab', 'Transition Lab'],
    ['/dj/transitions', 'Known Transitions'],
    ['/settings/appearance', 'Appearance · Settings'],
    ['/two-factor', 'Two-step verification'],
  ])('%s → %s', (path, title) => {
    expect(getRouteTitle(path)).toBe(title);
  });
});
