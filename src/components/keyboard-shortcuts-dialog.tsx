import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { KEYBOARD_SHORTCUTS, useKeyboardShortcutsDialog } from '@/lib/keyboard-shortcuts';

/**
 * The `?` cheatsheet (#285). Lists KEYBOARD_SHORTCUTS, so it shows exactly the keys the
 * player handles. Mounted once, in the root document (__root.tsx).
 */
export function KeyboardShortcutsDialog() {
  const open = useKeyboardShortcutsDialog((s) => s.open);
  const setOpen = useKeyboardShortcutsDialog((s) => s.setOpen);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-sm" sheet>
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>They work anywhere in the app, except while you type in a field.</DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col divide-y divide-border" aria-label="Keyboard shortcuts">
          {KEYBOARD_SHORTCUTS.map((s) => (
            <li key={s.id} data-shortcut={s.id} className="flex items-center justify-between gap-4 py-2 text-sm">
              <span>{s.label}</span>
              <kbd className="min-w-8 rounded-md border bg-muted px-2 py-0.5 text-center font-mono text-xs text-muted-foreground">
                {s.display}
              </kbd>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
