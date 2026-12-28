/**
 * Sign out and leave nothing of this account behind in the browser (#431).
 *
 * Signing out used to call `authClient.signOut()`, clear React Query and route to /login. The
 * player kept playing (the decks live outside the routes, and a song is usually fully buffered),
 * and the next person to sign in on the device inherited the previous account's queue,
 * preferences, discovery queue, set builder, pins, offline data and SW-cached API answers.
 *
 * Order matters:
 * 1. Stop the audio first, so it stops even if the network call fails.
 * 2. Sign out on the server (best effort: we clear locally either way).
 * 3. Clear each persisted store, then point it at a storage that drops writes. The player saves
 *    its position on pagehide/beforeunload; without this the reload would write the previous
 *    queue straight back. The in-memory state is NOT reset: that would broadcast an empty queue
 *    to the account's other devices.
 * 4. Delete the API/audio service-worker caches and the offline IndexedDB, plus loose keys.
 * 5. Full page load of /login: drops in-memory state, React Query, the playback WebSocket and
 *    the decks in one go.
 *
 * Device-level settings stay: theme, glass UI, low motion, page transitions, speaker output,
 * and the Lab's analysis cache (it holds beat grids, not anything about the account).
 */
import authClient from '@/lib/auth/auth-client';

/** localStorage keys that hold one account's data but don't belong to a zustand store */
export const LOOSE_USER_KEYS = ['aidj-library-pins'];
/** service-worker caches that hold one account's API answers or audio */
export const USER_CACHES = ['aidj-api-v1', 'aidj-audio-v1'];
/** IndexedDB databases with one account's data (listening history, feedback, preferences) */
export const USER_DATABASES = ['aidj-offline'];

const dropWrites = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

interface PersistedStore {
  persist: {
    clearStorage: () => void;
    setOptions: (o: { storage: typeof dropWrites }) => void;
  };
}

async function persistedStores(): Promise<PersistedStore[]> {
  // Dynamic: these are already loaded wherever the sign-out button is, so this costs nothing,
  // and the module doesn't pull every store into bundles that only need the button.
  const [audio, prefs, dq, df, sb, ls, st] = await Promise.all([
    import('@/lib/stores/audio'),
    import('@/lib/stores/preferences'),
    import('@/lib/stores/discovery-queue'),
    import('@/lib/stores/discovery-feed'),
    import('@/lib/stores/set-builder'),
    import('@/lib/stores/library-sync'),
    import('@/lib/stores/sleep-timer'),
  ]);
  return [
    audio.useAudioStore,
    prefs.usePreferencesStore,
    dq.useDiscoveryQueueStore,
    df.useDiscoveryFeedStore,
    sb.useSetBuilderStore,
    ls.useLibrarySyncStore,
    st.useSleepTimer,
  ] as unknown as PersistedStore[];
}

function stopAudio() {
  for (const el of Array.from(document.querySelectorAll('audio'))) {
    try { el.pause(); } catch { /* element already gone */ }
  }
  try {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    }
  } catch { /* not supported */ }
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Wipe this account's data from the browser. Exported for tests and for a session-expiry path. */
export async function clearUserData(): Promise<void> {
  try {
    const { useAudioStore } = await import('@/lib/stores/audio');
    useAudioStore.getState().setIsPlaying(false);
  } catch { /* store not loadable: the reload still stops it */ }

  for (const store of await persistedStores().catch(() => [])) {
    try {
      store.persist.clearStorage();
      store.persist.setOptions({ storage: dropWrites });
    } catch { /* keep going: one store must not block the rest */ }
  }
  for (const key of LOOSE_USER_KEYS) {
    try { localStorage.removeItem(key); } catch { /* storage disabled */ }
  }

  const timeout = new Promise<void>((r) => setTimeout(r, 1500));
  await Promise.race([
    Promise.all([
      ...USER_CACHES.map((c) => (typeof caches !== 'undefined' ? caches.delete(c).catch(() => false) : false)),
      ...USER_DATABASES.map((db) => (typeof indexedDB !== 'undefined' ? deleteDatabase(db) : undefined)),
    ]),
    timeout, // an open connection can block deleteDatabase; don't hold the sign-out on it
  ]);
}

/** The one sign-out every button uses. Ends on /login with a full page load. */
export async function signOutAndClear(): Promise<void> {
  stopAudio();
  try {
    await authClient.signOut();
  } catch (err) {
    console.warn('[sign-out] server sign-out failed; clearing this browser anyway', err);
  }
  await clearUserData();
  window.location.replace('/login');
}
