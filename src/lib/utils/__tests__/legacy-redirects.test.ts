import { describe, expect, it } from 'vitest';
import { legacyRedirect } from '../legacy-redirects';

describe('legacyRedirect', () => {
  it('sends old settings pages to their tab', () => {
    expect(legacyRedirect('/settings/playback')).toBe('/settings?tab=playback');
    expect(legacyRedirect('/settings/recommendations/')).toBe('/settings?tab=recommendations');
    expect(legacyRedirect('/settings/profile', '?x=1')).toBe('/settings?x=1&tab=profile');
  });
  it('moves retired pages', () => {
    expect(legacyRedirect('/library')).toBe('/library/artists');
    expect(legacyRedirect('/discover', '?q=a')).toBe('/dashboard/discover?q=a');
    expect(legacyRedirect('/dashboard/recommendations')).toBe('/dashboard');
  });
  it('leaves current pages alone', () => {
    for (const p of ['/settings', '/settings/unknown', '/library/artists', '/library/search', '/dashboard/recommendations/abc', '/dj/lab', '/api/library'])
      expect(legacyRedirect(p)).toBeNull();
  });
});
