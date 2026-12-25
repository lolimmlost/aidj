/**
 * The server's clock, as far as this device can tell. The time stamps of the queue, the position and
 * play/pause are compared between devices: with a clock that is minutes off, edits and plays were
 * refused, or won, for as many minutes. The iOS app does the same (PlaybackSync.serverSaid).
 */
let offset = 0;

/** `iso`: the server's time in an answer; `askedAt`: Date.now() when it was asked. */
export function noteServerTime(iso: unknown, askedAt: number, now = Date.now()): void {
  const server = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (!Number.isFinite(server) || now < askedAt || now - askedAt > 10_000) return;
  // From while we waited: this clock is right, as far as anybody can tell. The middle would put it
  // seconds off after a slow answer.
  const isRight = server >= askedAt && server <= now;
  offset = isRight ? 0 : Math.round(server - (askedAt + now) / 2);
}

/** A time of this device's clock, or now, by the server's. */
export const serverTime = (at = Date.now()): number => at + offset;
export const serverIso = (at?: number): string => new Date(serverTime(at)).toISOString();
/** The other way round: a time of the server's as one of this device's clock (ms). */
export const deviceTime = (iso: string): number => Date.parse(iso) - offset;

/**
 * The stamp of a change: now, and after what it changes. That can come from a device whose clock
 * runs ahead, and the server refuses what looks older.
 */
export function stampAfter(...before: Array<string | null | undefined>): string {
  const last = Math.max(...before.map((x) => Date.parse(x ?? '')).filter(Number.isFinite));
  return new Date(Math.max(serverTime(), last + 1)).toISOString();
}
