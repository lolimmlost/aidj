/**
 * Is a deck still downloading its song (#422)? On a slow link a deck can sit at readyState 0 for
 * many seconds while the file crawls in. That isn't a stall or an emptied deck: setting `src` again
 * or calling `load()` throws away everything fetched so far and starts over, so a slow song never
 * gets far enough to play.
 */

/** HTMLMediaElement.NETWORK_LOADING: the browser is fetching the source. */
export const NETWORK_LOADING = 2;

/** How recently the buffer has to have grown for a deck to count as downloading, not dead. */
export const BUFFER_GROWTH_WINDOW_MS = 15_000;

export function bufferedEnd(deck: HTMLMediaElement): number {
  const b = deck.buffered;
  return b && b.length > 0 ? b.end(b.length - 1) : 0;
}

/**
 * The deck holds a real song (this one, when `songId` is given), hasn't errored, and the browser is
 * still fetching it.
 */
export function isStillDownloading(deck: HTMLMediaElement | null, songId?: string): boolean {
  if (!deck) return false;
  const src = deck.src;
  if (!src || src.startsWith('data:')) return false;
  if (songId && !src.includes(songId)) return false;
  if (deck.error) return false;
  return deck.networkState === NETWORK_LOADING;
}

/**
 * Remembers when each source's buffer last grew, so the stall watchdog can tell a slow download
 * (buffer growing, playhead waiting) from a dead one (#422).
 */
export class BufferGrowth {
  private src = '';
  private end = 0;
  private grewAt = 0;

  /** Record the deck's buffer now; true when it grew since the last call for the same source. */
  update(deck: HTMLMediaElement, now: number): boolean {
    const end = bufferedEnd(deck);
    if (deck.src !== this.src) {
      this.src = deck.src;
      this.end = end;
      this.grewAt = end > 0 ? now : 0;
      return end > 0;
    }
    if (end > this.end + 0.05) {
      this.end = end;
      this.grewAt = now;
      return true;
    }
    return false;
  }

  /** The buffer of the deck's current source grew within the window. */
  grewRecently(deck: HTMLMediaElement, now: number, windowMs = BUFFER_GROWTH_WINDOW_MS): boolean {
    return deck.src === this.src && this.grewAt > 0 && now - this.grewAt < windowMs;
  }
}
