/**
 * Library pins: what sits at the top of the Library page, in your order. Saved per device
 * (localStorage), like the page's sort and view.
 *
 * A pin is 'liked' (Liked Songs), 'recent' (Recently Added, a playlist-like page of the newest
 * songs), or 'pl:<id>' (one of your playlists).
 */
import { useCallback, useEffect, useState } from 'react';

export type PinKey = 'liked' | 'recent' | `pl:${string}`;

export const PINS_KEY = 'aidj-library-pins';
export const DEFAULT_PINS: PinKey[] = ['liked', 'recent'];
export const MAX_PINS = 8;

const isPin = (v: unknown): v is PinKey => v === 'liked' || v === 'recent' || (typeof v === 'string' && /^pl:.+/.test(v));

export const playlistPin = (id: string): PinKey => `pl:${id}`;

export function readPins(): PinKey[] {
  try {
    const raw = localStorage.getItem(PINS_KEY);
    if (raw == null) return [...DEFAULT_PINS];
    const v = JSON.parse(raw);
    return Array.isArray(v) ? [...new Set(v.filter(isPin))].slice(0, MAX_PINS) : [...DEFAULT_PINS];
  } catch {
    return [...DEFAULT_PINS];
  }
}

function writePins(pins: PinKey[]) {
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(pins));
  } catch {
    // private mode: keeps working for this visit
  }
}

/** Pin at the end, or unpin. Pinning past MAX_PINS does nothing (returns the same list). */
export function togglePin(pins: PinKey[], key: PinKey): PinKey[] {
  if (pins.includes(key)) return pins.filter((p) => p !== key);
  return pins.length >= MAX_PINS ? pins : [...pins, key];
}

/** Move a pin up (-1) or down (+1); at either end it stays. */
export function movePin(pins: PinKey[], key: PinKey, by: -1 | 1): PinKey[] {
  const i = pins.indexOf(key);
  const j = i + by;
  if (i < 0 || j < 0 || j >= pins.length) return pins;
  const next = [...pins];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/** Pins for a page: read after mount (so the server render matches), saved on every change. */
export function useLibraryPins() {
  const [pins, setPins] = useState<PinKey[]>(DEFAULT_PINS);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- one read after mount
  useEffect(() => setPins(readPins()), []);
  const update = useCallback((fn: (p: PinKey[]) => PinKey[]) => {
    setPins((p) => {
      const next = fn(p);
      if (next !== p) writePins(next);
      return next;
    });
  }, []);
  return {
    pins,
    toggle: useCallback((key: PinKey) => update((p) => togglePin(p, key)), [update]),
    move: useCallback((key: PinKey, by: -1 | 1) => update((p) => movePin(p, key, by)), [update]),
    full: pins.length >= MAX_PINS,
  };
}
