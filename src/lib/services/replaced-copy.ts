/**
 * An older copy of the app, replaced by a newer one on the same device (#445).
 *
 * On iOS a copy of the PWA can keep running in the background after a new copy opens (#443). The old
 * one keeps its song in its players and its lock-screen controls, so the lock screen can show the old
 * copy's song, and play/pause bounce between the two copies (2026-11-30: a pause was answered by a
 * play 0.4 s later, every time). The in-browser channel between copies (page-copies.ts) never reached
 * the old copy there, so the server tells it instead: when a newer copy connects with the same device
 * id, the older one gets a `replaced` message.
 *
 * A paused old copy then lets go: it empties its players and clears the lock screen, so iOS has
 * nothing of it left to show or to resume. If it's brought back on screen it reloads, coming back as a
 * fresh copy with the saved queue. A copy that is playing keeps playing: that's the one in use.
 */

export interface ReleaseDeps {
  /** true while this copy plays (the store's isPlaying) */
  isPlaying: () => boolean;
  audios: () => HTMLAudioElement[];
  mediaSession?: MediaSession | null;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener'>;
  reload?: () => void;
  log?: (ev: string, data?: Record<string, unknown>) => void;
}

let released = false;

/** This copy let go of its players after a newer copy opened (it reloads when it's shown again). */
export const isReleasedCopy = () => released;

/** For tests. */
export function resetReleasedCopy() {
  released = false;
}

const ACTIONS: MediaSessionAction[] = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto'];

/**
 * Handle the server's `replaced` message. Returns true when this copy let go, false when it kept going
 * (it's playing, or it already let go).
 */
export function releaseReplacedCopy(byPage: string, deps: ReleaseDeps): boolean {
  if (released) return false;
  const sounding = deps.audios().some((a) => !a.paused);
  if (deps.isPlaying() || sounding) {
    deps.log?.('newer copy opened, this one is playing: keeping it', { byPage });
    return false;
  }
  released = true;
  for (const a of deps.audios()) {
    try {
      a.pause();
      a.removeAttribute('src');
      a.load();
    } catch {
      /* an element that can't reset still has no source to resume */
    }
  }
  const ms = deps.mediaSession;
  if (ms) {
    try {
      ms.metadata = null;
      ms.playbackState = 'none';
      for (const action of ACTIONS) ms.setActionHandler(action, null);
    } catch {
      /* older WebKit: metadata cleared is enough */
    }
  }
  deps.log?.('replaced by a newer copy: players emptied, lock screen cleared', { byPage });
  const doc = deps.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const reload = deps.reload ?? (() => location.reload());
  doc?.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'visible') reload();
  });
  return true;
}
