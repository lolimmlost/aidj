import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PINS, MAX_PINS, PINS_KEY, movePin, playlistPin, readPins, togglePin, type PinKey } from '../pins';
import { addedLabel } from '@/components/playlists/GlassRecentlyAdded';

describe('library pins', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to Liked Songs and Recently Added', () => {
    expect(readPins()).toEqual(DEFAULT_PINS);
  });

  it('keeps an empty list (everything unpinned) and drops junk', () => {
    localStorage.setItem(PINS_KEY, '[]');
    expect(readPins()).toEqual([]);
    localStorage.setItem(PINS_KEY, JSON.stringify(['recent', 'bogus', 3, 'pl:abc', 'recent']));
    expect(readPins()).toEqual(['recent', 'pl:abc']);
    localStorage.setItem(PINS_KEY, '{not json');
    expect(readPins()).toEqual(DEFAULT_PINS);
  });

  it('pins at the end, unpins, and stops at the cap', () => {
    let p: PinKey[] = ['liked'];
    p = togglePin(p, playlistPin('a'));
    expect(p).toEqual(['liked', 'pl:a']);
    p = togglePin(p, 'liked');
    expect(p).toEqual(['pl:a']);
    const full = Array.from({ length: MAX_PINS }, (_, i) => playlistPin(String(i)));
    expect(togglePin(full, 'recent')).toBe(full);
  });

  it('moves up and down, not past the ends', () => {
    const p: PinKey[] = ['liked', 'recent', 'pl:a'];
    expect(movePin(p, 'pl:a', -1)).toEqual(['liked', 'pl:a', 'recent']);
    expect(movePin(p, 'liked', 1)).toEqual(['recent', 'liked', 'pl:a']);
    expect(movePin(p, 'liked', -1)).toBe(p);
    expect(movePin(p, 'pl:a', 1)).toBe(p);
  });
});

describe('addedLabel', () => {
  const now = new Date(2026, 10, 29, 18, 0).getTime();
  it('reads like a date added', () => {
    expect(addedLabel(new Date(2026, 10, 29, 1).toISOString(), now)).toBe('Today');
    expect(addedLabel(new Date(2026, 10, 28, 23).toISOString(), now)).toBe('Yesterday');
    expect(addedLabel(new Date(2026, 10, 25).toISOString(), now)).toBe('4 days ago');
    expect(addedLabel(new Date(2026, 10, 2).toISOString(), now)).toMatch(/Nov/);
    expect(addedLabel(undefined, now)).toBe('');
  });
});
