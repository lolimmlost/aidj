/**
 * Where "More like this" puts its picks in the queue.
 *
 * Picks blend in at random spots, so it feels like a DJ working them in rather than a block, but only
 * within the next `spread` songs: in a 300-song queue, "anywhere" meant picks you wouldn't hear for
 * hours. The first pick always lands in the next 1–3 songs so the tap has an audible answer.
 */

export const NUDGE_DEFAULTS = { count: 5, spread: 10 };
export const NUDGE_LIMITS = { count: { min: 1, max: 10 }, spread: { min: 3, max: 30 } };

/**
 * Insert `picks` into `playlist` after `currentIndex`. Returns the new playlist.
 * `random` is injectable for tests.
 */
export function placeNudgePicks<T>(playlist: T[], currentIndex: number, picks: T[], spread: number, random: () => number = Math.random): T[] {
  const start = currentIndex + 1;
  const window = Math.max(1, Math.min(NUDGE_LIMITS.spread.max, Math.round(spread)));
  let out = [...playlist];
  picks.forEach((song, i) => {
    const upcoming = out.length - start;
    let pos: number;
    if (upcoming <= 0) pos = out.length;
    else if (i === 0) pos = start + Math.floor(random() * Math.min(3, upcoming + 1));
    else {
      // the window grows by the picks already placed, so earlier picks don't squeeze later ones out
      const end = Math.min(out.length, start + window + i);
      pos = start + Math.floor(random() * (end - start + 1));
    }
    out = [...out.slice(0, pos), song, ...out.slice(pos)];
  });
  return out;
}
