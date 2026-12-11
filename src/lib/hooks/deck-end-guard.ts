/**
 * Guards for the end-of-song safety net and the scrobble threshold in useDeckEventHandlers, when a
 * stream's duration is Infinity and the song's tag duration stands in for it.
 *
 * Why: iOS Safari keeps reporting the previous stream's position while a new src loads. On
 * 2026-11-29 a deck paused at 662.8 s in a long track resumed; every queued song (all under 11 min)
 * then looked finished the moment it loaded, so the safety net skipped 42 songs in ~2 s and
 * scrobbled 45 of them.
 */

/** Seconds past the song's length a position may be and still belong to that song. */
export const POSITION_OVERSHOOT_S = 5;

/**
 * Is this position plausibly inside this song? A real playthrough crosses the end a fraction of a
 * second at a time; a position far past it is left over from another stream.
 */
export function positionFitsSong(currentTime: number, duration: number): boolean {
  return duration > 0 && currentTime >= 0 && currentTime <= duration + POSITION_OVERSHOOT_S;
}

/** Caps automatic end-of-song advances: at most `max` within `windowMs`. */
export class AutoAdvanceBreaker {
  private times: number[] = [];

  constructor(
    private readonly max = 3,
    private readonly windowMs = 10_000,
  ) {}

  /** Records an advance and says whether it's allowed. Refused advances aren't recorded. */
  allow(now = Date.now()): boolean {
    this.times = this.times.filter((t) => now - t < this.windowMs);
    if (this.times.length >= this.max) return false;
    this.times.push(now);
    return true;
  }
}
