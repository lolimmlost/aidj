/**
 * Position handoff for a playback transfer between devices (#584).
 *
 * A transfer used to start the song on the new device at the position stored
 * in the DB, which is only as fresh as the source's last push (often the song
 * change, so 0:00), and the already-loaded deck was never seeked at all.
 *
 * Now:
 * - The device giving up playback broadcasts its exact position with the pause
 *   (a `state_update` whose payload carries `handoff`).
 * - A device that starts a transfer away from itself also puts its position in
 *   the `transfer` message.
 * - The receiver takes the best position it has (source handoff > transfer
 *   payload > DB position extrapolated by the time since it was stamped) and
 *   seeks its deck there before play(). A handoff that arrives after the
 *   receiver already started on an estimate corrects it if the gap is audible.
 *
 * Client-only module state; no store fields, so audio.ts is untouched.
 */

export interface HandoffPosition {
  songId: string;
  positionMs: number;
}

/** A handoff older than this isn't for the transfer in hand. */
export const HANDOFF_TTL_MS = 10_000;
/** A late source handoff can still correct an estimated start this long after it. */
export const CORRECTION_WINDOW_MS = 10_000;
/** Below this the estimate is close enough: don't jump the audio. */
export const CORRECTION_THRESHOLD_MS = 1_500;
/** Don't start within this much of the end of the song. */
const END_MARGIN_MS = 1_000;

let lastHandoff: (HandoffPosition & { receivedAt: number }) | null = null;
let estimatedStart: (HandoffPosition & { at: number; sourcePlaysOn: boolean }) | null = null;

/** Parse a value from a WS payload into a handoff, or null if it isn't one. */
export function parseHandoff(value: unknown): HandoffPosition | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { songId?: unknown; positionMs?: unknown };
  if (typeof v.songId !== 'string' || !v.songId) return null;
  if (typeof v.positionMs !== 'number' || !Number.isFinite(v.positionMs) || v.positionMs < 0) return null;
  return { songId: v.songId, positionMs: v.positionMs };
}

export interface TransferPositionInput {
  /** The song the receiver is about to play. */
  songId: string | null;
  /** Its duration, when known. */
  durationMs: number | null;
  /** Exact position the source sent when it paused for this transfer. */
  handoff: HandoffPosition | null;
  /** Position carried in the transfer message (the initiator was the player). */
  payload: HandoffPosition | null;
  /** Position stored on the server, and when it was stamped (ISO). */
  serverPositionMs: number;
  serverPositionUpdatedAt: string | null | undefined;
  /** Whether the source was playing when the transfer arrived. */
  sourceWasPlaying: boolean;
  now: number;
}

export type TransferPositionSource = 'handoff' | 'payload' | 'server-extrapolated' | 'server';

export interface TransferPosition {
  positionMs: number;
  /** 'handoff' is exact; the rest are estimates a late handoff may correct. */
  source: TransferPositionSource;
}

function clampToSong(ms: number, durationMs: number | null): number {
  let out = Math.max(0, ms);
  if (durationMs && durationMs > END_MARGIN_MS) out = Math.min(out, durationMs - END_MARGIN_MS);
  return Math.round(out);
}

/**
 * Where the receiving device should start the song. Pure: callers pass `now`.
 */
export function resolveTransferPosition(input: TransferPositionInput): TransferPosition {
  const { songId, durationMs, handoff, payload } = input;
  if (songId && handoff && handoff.songId === songId) {
    return { positionMs: clampToSong(handoff.positionMs, durationMs), source: 'handoff' };
  }
  if (songId && payload && payload.songId === songId) {
    return { positionMs: clampToSong(payload.positionMs, durationMs), source: 'payload' };
  }
  const base = Number.isFinite(input.serverPositionMs) ? Math.max(0, input.serverPositionMs) : 0;
  const stampedAt = input.serverPositionUpdatedAt ? Date.parse(input.serverPositionUpdatedAt) : NaN;
  if (input.sourceWasPlaying && Number.isFinite(stampedAt)) {
    // While the source played, the stored position kept moving: add the time
    // since it was stamped. (A stamp "in the future" is clock skew: add nothing.)
    const elapsed = Math.max(0, input.now - stampedAt);
    return { positionMs: clampToSong(base + elapsed, durationMs), source: 'server-extrapolated' };
  }
  return { positionMs: clampToSong(base, durationMs), source: 'server' };
}

/**
 * Record the handoff a source sent us. If we already started this song on an
 * estimate, returns how far ahead (ms, negative = behind) the estimate was, so
 * the caller can shift the deck; null when no correction is due.
 */
export function noteSourceHandoff(handoff: HandoffPosition, now = Date.now()): number | null {
  lastHandoff = { ...handoff, receivedAt: now };
  const start = estimatedStart;
  if (!start || start.songId !== handoff.songId || now - start.at > CORRECTION_WINDOW_MS) return null;
  estimatedStart = null; // one correction per transfer
  lastHandoff = null; // used up: the start already happened
  // A source that stopped only when it heard us play went on as long as we have.
  const here = start.positionMs + (start.sourcePlaysOn ? now - start.at : 0);
  const delta = here - handoff.positionMs;
  return Math.abs(delta) > CORRECTION_THRESHOLD_MS ? delta : null;
}

/** The source's handoff for this song, if one arrived recently. Consumes it. */
export function takeRecentHandoff(songId: string | null, now = Date.now()): HandoffPosition | null {
  const h = lastHandoff;
  if (!h || !songId || h.songId !== songId || now - h.receivedAt > HANDOFF_TTL_MS) return null;
  lastHandoff = null;
  return { songId: h.songId, positionMs: h.positionMs };
}

/**
 * We started a transfer on this position. Estimates stay open to one late correction.
 * `sourcePlaysOn`: the source wasn't asked to stop first, it does when it hears us play.
 */
export function markTransferStarted(
  songId: string,
  position: TransferPosition,
  now = Date.now(),
  { sourcePlaysOn = false }: { sourcePlaysOn?: boolean } = {},
): void {
  estimatedStart = position.source === 'handoff' ? null : { songId, positionMs: position.positionMs, at: now, sourcePlaysOn };
}

// --- Play here --------------------------------------------------------------

/** What another device last told us about itself (the store's `remoteDevice`). */
export interface HeardDevice {
  isPlaying: boolean;
  songId?: string | null;
  currentPositionMs?: number;
  /** When that position was true, on this device's clock. */
  updatedAt?: number;
  /** When it last started or stopped playing, on its own clock. */
  playStateUpdatedAt?: string | null;
  /** The position was picked here since (the scrubber, while following): it isn't that device's. */
  chosenHere?: boolean;
}

type PlayedSong = { id: string; duration?: number };

/**
 * Where the device we follow is now in this song: the last position it told us plus the time
 * since. Null when it isn't playing it, or never said.
 */
export function followedPosition(
  heard: HeardDevice | null | undefined,
  song: PlayedSong | null | undefined,
  now = Date.now(),
): TransferPosition | null {
  if (!heard?.isPlaying || !song || heard.songId !== song.id || heard.currentPositionMs == null || !heard.updatedAt) return null;
  return resolveTransferPosition({
    songId: song.id,
    durationMs: song.duration ? song.duration * 1000 : null,
    handoff: null, // it sends that as it stops, and it still plays
    payload: null,
    serverPositionMs: heard.currentPositionMs,
    serverPositionUpdatedAt: new Date(heard.updatedAt).toISOString(),
    sourceWasPlaying: true,
    now,
  });
}

/**
 * Play pressed here while another device plays this song: where to go on from, in seconds. Null
 * when it isn't playing it. The deck is sent there, and the exact position the other device sends
 * as it stops can still correct it, unless the place was picked here.
 */
export function takeOverAt(heard: HeardDevice | null | undefined, song: PlayedSong | null | undefined, now = Date.now()): number | null {
  const position = followedPosition(heard, song, now);
  if (!position || !song) return null;
  const positionSec = position.positionMs / 1000;
  markTransferStarted(song.id, heard?.chosenHere ? { ...position, source: 'handoff' } : position, now, { sourcePlaysOn: true });
  requestHandoffSeek({ songId: song.id, positionSec }, now);
  return positionSec;
}

/**
 * When music started here, as the other devices compare it: now, or just after the play it takes
 * over from when that device's clock runs ahead. Theirs would still look newer otherwise, and win.
 */
export function playStampAfter(heard: HeardDevice | null | undefined, now = Date.now()): string {
  const theirs = heard?.playStateUpdatedAt ? Date.parse(heard.playStateUpdatedAt) : NaN;
  return new Date(theirs >= now ? theirs + 1 : now).toISOString();
}

// --- Deck seek bridge -------------------------------------------------------
// The sync hook knows the position; PlayerBar owns the decks. PlayerBar
// registers an applier that seeks the active deck when it already has the
// song; otherwise the request waits until that song's canplay takes it.

export type HandoffSeekRequest =
  | { songId: string; positionSec: number }
  | { songId: string; shiftSec: number };

/** Seek the active deck now; return false if it doesn't have this song ready. */
export type HandoffSeekApplier = (req: HandoffSeekRequest) => boolean;

let applier: HandoffSeekApplier | null = null;
let pendingSeek: { songId: string; positionSec: number; at: number } | null = null;

export function registerHandoffSeekApplier(fn: HandoffSeekApplier): () => void {
  applier = fn;
  return () => {
    if (applier === fn) applier = null;
  };
}

export function requestHandoffSeek(req: HandoffSeekRequest, now = Date.now()): void {
  if ('shiftSec' in req) {
    // A correction for a start that hasn't reached the deck yet: fix the pending seek.
    if (pendingSeek && pendingSeek.songId === req.songId) {
      pendingSeek = { ...pendingSeek, positionSec: Math.max(0, pendingSeek.positionSec - req.shiftSec) };
      return;
    }
    applier?.(req);
    return;
  }
  pendingSeek = { songId: req.songId, positionSec: req.positionSec, at: now };
  if (applier?.(req)) pendingSeek = null;
}

/** For the song loader's canplay: the handoff position for this song, if one waits. */
export function takePendingHandoffSeek(songId: string | null | undefined, now = Date.now()): number | null {
  const p = pendingSeek;
  if (!p || !songId || p.songId !== songId) return null;
  pendingSeek = null;
  if (now - p.at > HANDOFF_TTL_MS) return null;
  return p.positionSec;
}

/** Tests only. */
export function resetHandoffState(): void {
  lastHandoff = null;
  estimatedStart = null;
  pendingSeek = null;
  applier = null;
}
