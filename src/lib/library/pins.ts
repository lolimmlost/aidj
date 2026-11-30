/**
 * Library pins: what sits at the top of the Library page, in your order. Saved per device
 * (localStorage), like the page's sort and view.
 *
 * A pin is 'liked' (Liked Songs), 'recent' (Recently Added, a playlist-like page of the newest
 * songs), or 'pl:<id>' (one of your playlists).
 */
import { useCallback, useSyncExternalStore } from 'react';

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

// One store for every component showing pins (Home and Library, the tiles and the ⋯ menus), so a
// pin made in one place shows everywhere at once. Read from localStorage on first use in the browser.
let current: PinKey[] | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
function snapshot(): PinKey[] {
  if (current === null) current = readPins();
  return current;
}
// another tab changed them
const onStorage = (e: StorageEvent) => {
  if (e.key !== PINS_KEY) return;
  current = readPins();
  emit();
};
function subscribe(l: () => void) {
  listeners.add(l);
  if (listeners.size === 1) window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}
function setPins(next: PinKey[]) {
  if (next === current) return;
  current = next;
  writePins(next);
  emit();
}
const serverSnapshot = () => DEFAULT_PINS;

/** The pins, shared by every caller; the server render uses the defaults. */
export function useLibraryPins() {
  const pins = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const toggle = useCallback((key: PinKey) => setPins(togglePin(snapshot(), key)), []);
  const move = useCallback((key: PinKey, by: -1 | 1) => setPins(movePin(snapshot(), key, by)), []);
  return { pins, toggle, move, full: pins.length >= MAX_PINS };
}

/** Tests only: forget the cached pins. */
export function resetPinsForTest() {
  current = null;
}
