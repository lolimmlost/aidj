/**
 * Back button rule: past the first few seconds of a song, Back restarts it; within them, Back
 * goes to the previous song (as Spotify and Apple Music do). Used by the player's own buttons and
 * lock screen (PlayerBar) and by a Back pressed on another device controlling this one.
 */
export const RESTART_THRESHOLD_SECONDS = 3;

/** Fired on window when a remote Back should restart the current song (PlayerBar seeks the deck). */
export const RESTART_CURRENT_EVENT = 'aidj:restart-current-song';

export function shouldRestartOnPrevious(positionSeconds: number): boolean {
  return Number.isFinite(positionSeconds) && positionSeconds > RESTART_THRESHOLD_SECONDS;
}
