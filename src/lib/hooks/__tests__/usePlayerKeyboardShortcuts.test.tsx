import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

// The shared setup automocks react-dom; the dialog needs its real portal.
vi.mock('react-dom', async (importOriginal) => await importOriginal());
vi.mock('@/lib/hooks/useGlassUi', () => ({ useGlassUi: () => false }));
vi.mock('@/lib/hooks/useIsPhone', () => ({ useIsPhone: () => false }));

import { usePlayerKeyboardShortcuts } from '../usePlayerKeyboardShortcuts';
import { KeyboardShortcutsDialog } from '@/components/keyboard-shortcuts-dialog';
import {
  KEYBOARD_SHORTCUTS,
  isTypingTarget,
  useKeyboardShortcutsDialog,
  withShortcut,
  type ShortcutId,
} from '@/lib/keyboard-shortcuts';

const handlers = {
  togglePlayPause: vi.fn(),
  seek: vi.fn(),
  changeVolume: vi.fn(),
  toggleLike: vi.fn(),
  toggleShuffle: vi.fn(),
};

function Harness() {
  usePlayerKeyboardShortcuts({ ...handlers, currentTime: 30, duration: 120, volume: 0.8 });
  return (
    <>
      <input aria-label="Search" />
      <textarea aria-label="Notes" />
      <div aria-label="Editor" contentEditable suppressContentEditableWarning tabIndex={0}>
        text
      </div>
      <KeyboardShortcutsDialog />
    </>
  );
}

/** What each shortcut is expected to do, checked against the hook's real handlers. */
const EXPECT: Record<ShortcutId, () => void> = {
  playPause: () => expect(handlers.togglePlayPause).toHaveBeenCalledTimes(1),
  seekBack: () => expect(handlers.seek).toHaveBeenCalledWith(25),
  seekForward: () => expect(handlers.seek).toHaveBeenCalledWith(35),
  mute: () => expect(handlers.changeVolume).toHaveBeenCalledWith(0),
  like: () => expect(handlers.toggleLike).toHaveBeenCalledTimes(1),
  shuffle: () => expect(handlers.toggleShuffle).toHaveBeenCalledTimes(1),
  help: () => expect(useKeyboardShortcutsDialog.getState().open).toBe(true),
};

function press(key: string, target: Element | Document = document) {
  act(() => {
    fireEvent.keyDown(target, { key });
  });
}

function somethingHappened() {
  return (
    Object.values(handlers).some((h) => h.mock.calls.length > 0) || useKeyboardShortcutsDialog.getState().open
  );
}

function reset() {
  vi.clearAllMocks();
  act(() => useKeyboardShortcutsDialog.setState({ open: false }));
  (document.activeElement as HTMLElement | null)?.blur?.();
}

describe('usePlayerKeyboardShortcuts and the shortcut registry (#285)', () => {
  beforeEach(() => {
    reset();
  });

  it('opens the shortcuts dialog on ? outside an input', () => {
    render(<Harness />);
    expect(screen.queryByRole('dialog')).toBeNull();
    press('?');
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy();
  });

  it('does not open the dialog when ? is typed in an input, a textarea or a contenteditable', () => {
    render(<Harness />);
    for (const name of ['Search', 'Notes', 'Editor']) {
      const field = screen.getByLabelText(name);
      field.focus();
      press('?', field);
      expect(useKeyboardShortcutsDialog.getState().open).toBe(false);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lists exactly the registry entries in the dialog', () => {
    render(<Harness />);
    press('?');
    const list = screen.getByRole('list', { name: 'Keyboard shortcuts' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-shortcut'))).toEqual(KEYBOARD_SHORTCUTS.map((s) => s.id));
    KEYBOARD_SHORTCUTS.forEach((s, i) => {
      expect(within(items[i]).getByText(s.label)).toBeTruthy();
      expect(within(items[i]).getByText(s.display)).toBeTruthy();
    });
  });

  it('handles every key in the registry, each with its own action', () => {
    render(<Harness />);
    for (const shortcut of KEYBOARD_SHORTCUTS) {
      for (const key of shortcut.keys) {
        reset();
        press(key);
        EXPECT[shortcut.id]();
      }
    }
  });

  it('handles no key that is missing from the registry', () => {
    render(<Harness />);
    const registered = new Set(KEYBOARD_SHORTCUTS.flatMap((s) => s.keys));
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const candidates = [
      ...letters,
      ...letters.toUpperCase(),
      ...'0123456789',
      ...'`~!@#$%^&*()-_=+[]{}\\|;:\'",.<>/?',
      ' ',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Enter',
      'Escape',
      'Tab',
      'Backspace',
      'Delete',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'MediaPlayPause',
      'MediaTrackNext',
      'MediaTrackPrevious',
      'F1',
    ];
    for (const key of candidates) {
      reset();
      press(key);
      expect({ key, handled: somethingHappened() }).toEqual({ key, handled: registered.has(key) });
    }
  });

  it('keeps the player shortcuts out of text fields', () => {
    render(<Harness />);
    const field = screen.getByLabelText('Search');
    field.focus();
    press(' ', field);
    press('l', field);
    expect(somethingHappened()).toBe(false);
  });

  it('puts the key in button labels', () => {
    expect(withShortcut('Like', 'like')).toBe('Like (L)');
    expect(withShortcut('Play', 'playPause')).toBe('Play (Space)');
  });

  it('treats inputs, textareas and contenteditable as typing targets', () => {
    const div = document.createElement('div');
    div.setAttribute('contenteditable', 'true');
    const inner = document.createElement('span');
    div.appendChild(inner);
    expect(isTypingTarget(document.createElement('input'))).toBe(true);
    expect(isTypingTarget(document.createElement('textarea'))).toBe(true);
    expect(isTypingTarget(inner)).toBe(true);
    expect(isTypingTarget(document.createElement('button'))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
