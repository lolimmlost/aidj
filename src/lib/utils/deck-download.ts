/**
 * Is a deck's song still on its way (#422)? On a slow connection a deck can stand there for a minute or
 * more with too little to play. Setting `src` again or calling `load()` throws away what has come and
 * starts over, so the song never gets far enough. When the connection has died it looks the same, and
 * there a new start is the only help. What tells the two apart, measured with a slow server:
 *
 * - Chromium and Firefox fire `progress` about three times a second while bytes arrive, also before
 *   there is anything to play. `buffered` is no help: it is empty until then.
 * - Safari (every browser on an iPhone) fires none before the first sound, and after that one for each
 *   second of music: every 10 to 16 s at 3 KB/s. Before it knows the song it gives up by itself, with an
 *   error about 9 s after the last byte; later it doesn't. In the middle of a song it collects a reserve
 *   first: it stands still then, although it says that it has enough to play on.
 */

/** HTMLMediaElement: the browser is fetching the song. */
const NETWORK_LOADING = 2;
const HAVE_NOTHING = 0;
const HAVE_METADATA = 1;
const HAVE_FUTURE_DATA = 3;
const HAVE_ENOUGH_DATA = 4;

/** How long a deck is believed after its last sign: for the first byte a server may need a while. */
export const FIRST_BYTE_MS = 15_000;
export const NEXT_BYTE_MS = 5_000;
/** The same for Safari: before it knows the song, before the first sound, and later. */
export const SAFARI_MS = [60_000, 25_000, 20_000] as const;

const isSafari = () => /^Apple/.test(navigator.vendor);

/** When a deck last asked for its song, or got some of it. */
const signs = new WeakMap<HTMLMediaElement, { at: number; asked: boolean }>();

/** For a deck's `loadstart`, `progress` and `loadedmetadata`. */
export function noteDownload(e: { type: string; currentTarget: HTMLMediaElement }): void {
  signs.set(e.currentTarget, { at: Date.now(), asked: e.type === 'loadstart' });
}

/**
 * Until when a deck is believed that its song is coming. null for one that doesn't wait for its song: it
 * has enough to play, isn't fetching, or has failed. `awayMs`: the page was just hidden for that long.
 * iOS may have cut the connection then, and Safari wouldn't show it.
 */
export function believedUntil(deck: HTMLMediaElement | null, awayMs = 0): number | null {
  if (!deck?.src || deck.src.startsWith('data:') || deck.error || deck.networkState !== NETWORK_LOADING) return null;
  const safari = isSafari();
  if (deck.readyState >= (safari ? HAVE_ENOUGH_DATA : HAVE_FUTURE_DATA)) return null;
  const sign = signs.get(deck);
  if (!sign) return 0;
  const patience = !safari
    ? sign.asked ? FIRST_BYTE_MS : NEXT_BYTE_MS
    : awayMs >= NEXT_BYTE_MS ? NEXT_BYTE_MS : SAFARI_MS[deck.readyState === HAVE_NOTHING ? 0 : deck.readyState === HAVE_METADATA ? 1 : 2];
  return sign.at + patience;
}

/** The deck's song (this one, if given) isn't ready, but it is coming: don't start its download over. */
export function isArriving(deck: HTMLMediaElement | null, { songId, awayMs }: { songId?: string; awayMs?: number } = {}): boolean {
  const until = believedUntil(deck, awayMs);
  return until !== null && Date.now() < until && (!songId || !!deck?.src.includes(songId));
}
