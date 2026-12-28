import { create } from 'zustand';

/**
 * The player's keyboard shortcuts, in one place (#285).
 *
 * `usePlayerKeyboardShortcuts` handles exactly these keys, the `?` dialog lists them,
 * and the player buttons put them in their tooltips. A test fails if the hook and this
 * list drift apart, so add a key here when you add one to the hook.
 */

export type ShortcutId = 'playPause' | 'seekBack' | 'seekForward' | 'mute' | 'like' | 'shuffle' | 'help';

export interface KeyboardShortcut {
  id: ShortcutId;
  /** `KeyboardEvent.key` values that trigger it. */
  keys: readonly string[];
  /** How the key is shown to people. */
  display: string;
  label: string;
}

export const KEYBOARD_SHORTCUTS: readonly KeyboardShortcut[] = [
  { id: 'playPause', keys: [' '], display: 'Space', label: 'Play / pause' },
  { id: 'seekBack', keys: ['ArrowLeft'], display: '←', label: 'Back 5 seconds' },
  { id: 'seekForward', keys: ['ArrowRight'], display: '→', label: 'Forward 5 seconds' },
  { id: 'mute', keys: ['m', 'M'], display: 'M', label: 'Mute / unmute' },
  { id: 'like', keys: ['l', 'L'], display: 'L', label: 'Like / unlike' },
  { id: 'shuffle', keys: ['s', 'S'], display: 'S', label: 'Shuffle' },
  { id: 'help', keys: ['?'], display: '?', label: 'Show keyboard shortcuts' },
];

export function getShortcut(id: ShortcutId): KeyboardShortcut {
  const shortcut = KEYBOARD_SHORTCUTS.find((s) => s.id === id);
  if (!shortcut) throw new Error(`Unknown keyboard shortcut: ${id}`);
  return shortcut;
}

/** A button label with its key, e.g. `withShortcut('Like', 'like')` → "Like (L)". */
export function withShortcut(label: string, id: ShortcutId): string {
  return `${label} (${getShortcut(id).display})`;
}

/**
 * True when focus is somewhere you type (input, textarea, contenteditable), where the
 * player's shortcuts must stay out of the way.
 */
export function isTypingTarget(el: Element | null | undefined): boolean {
  if (!el) return false;
  if (['INPUT', 'TEXTAREA'].includes(el.tagName)) return true;
  if ((el as HTMLElement).isContentEditable) return true;
  // jsdom has no isContentEditable, so check the attribute too.
  return !!el.closest?.('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
}

interface KeyboardShortcutsDialogState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

/** Open state of the shortcuts dialog, so the `?` key and a settings row can both open it. */
export const useKeyboardShortcutsDialog = create<KeyboardShortcutsDialogState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

export function openKeyboardShortcuts(): void {
  useKeyboardShortcutsDialog.getState().setOpen(true);
}
