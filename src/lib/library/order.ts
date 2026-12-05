/**
 * "Your order" for playlists: one saved list of ids (localStorage `playlist-order`, shared with the
 * desktop list's drag and drop). Playlists not in it yet go after, in the order given.
 */

/** Every id in `all`, saved ones first in their saved order. */
export function fullOrder(all: string[], saved: string[]): string[] {
  const have = new Set(all);
  const out = saved.filter((id) => have.has(id));
  const seen = new Set(out);
  for (const id of all) if (!seen.has(id)) out.push(id);
  return out;
}

/**
 * Move `active` to where `over` is, when only `shown` (a filtered slice of `order`) is on screen.
 * The shown ids are reordered among the slots they already hold, so hidden ones (pinned, filtered
 * out) keep their places.
 */
export function moveWithin(order: string[], shown: string[], active: string, over: string): string[] {
  const from = shown.indexOf(active);
  const to = shown.indexOf(over);
  if (from < 0 || to < 0 || from === to) return order;
  const moved = [...shown];
  moved.splice(to, 0, ...moved.splice(from, 1));
  const shownSet = new Set(shown);
  let k = 0;
  return order.map((id) => (shownSet.has(id) ? moved[k++] : id));
}
