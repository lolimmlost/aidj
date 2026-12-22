import type { Song } from '@/lib/types/song';

/** How a song you added yourself is tagged (see UserQueued in the audio store). */
type Tag = 'next' | 'end' | 'now';

/** One edit you made to the songs ahead (Play next, remove, move, clear), kept for undo and redo. */
export interface QueueEdit {
  /** What it did, as it reads after "Undid": `removing “Title”`. */
  label: string;
  /** The songs ahead, before and after it. */
  before: Song[];
  after: Song[];
  /** The song that played when it was made. */
  anchorId: string;
  shuffled: boolean;
  /** Songs it added: the tag they got, and the one each had before. */
  added?: { tag: Tag; had: Record<string, Tag | undefined> };
}

export interface QueueView {
  playlist: Song[];
  currentSongIndex: number;
  isShuffled: boolean;
  aiQueuedSongIds?: Set<string>;
  queueUndo?: QueueEdit[];
  queueRedo?: QueueEdit[];
}

export const QUEUE_HISTORY_MAX = 20;

export const songLabel = (s: Song | undefined) => `“${s?.title || s?.name || 'a song'}”`;
export const songsLabel = (songs: Song[]) => (songs.length === 1 ? songLabel(songs[0]) : `${songs.length} songs`);

/** `list` without the songs in `gone`; a song that is in both twice goes twice. */
function without(list: Song[], gone: Song[]): Song[] {
  if (gone.length === 0) return list;
  const left = new Map<string, number>();
  for (const s of gone) left.set(s.id, (left.get(s.id) ?? 0) + 1);
  return list.filter((s) => {
    const n = left.get(s.id) ?? 0;
    if (n > 0) left.set(s.id, n - 1);
    return n === 0;
  });
}

const ahead = (q: QueueView) => q.playlist.slice(q.currentSongIndex + 1);

/** The songs of `list` that have played (or been skipped past) since the edit. */
function playedSince(q: QueueView, edit: QueueEdit, list: Song[]): Song[] {
  let at = -1;
  for (let i = 0; i <= q.currentSongIndex; i++) if (q.playlist[i]?.id === edit.anchorId) at = i;
  if (at < 0) return []; // Back went to before that song: nothing since
  const heard = q.playlist.slice(at + 1, q.currentSongIndex + 1);
  return without(heard, without(heard, list)); // heard ∩ list
}

/** False once the queue it was made on is gone (its song isn't there any more) or was re-ordered by shuffle. */
export function canApply(q: QueueView, edit: QueueEdit | undefined): edit is QueueEdit {
  return !!edit && edit.shuffled === q.isShuffled && q.playlist.some((s) => s.id === edit.anchorId);
}

/** What the next undo / redo would take back or do again, or null. */
export function historyLabels(q: QueueView): { undo: string | null; redo: string | null } {
  const undo = q.queueUndo?.at(-1);
  const redo = q.queueRedo?.at(-1);
  return { undo: canApply(q, undo) ? undo.label : null, redo: canApply(q, redo) ? redo.label : null };
}

/**
 * The songs ahead once the queue goes from one side of an edit to the other. What happened
 * since stays: songs that played don't come back, songs added since (AI DJ picks) keep their place.
 * Except after a clear: what the AI DJ put in the emptied queue goes when your songs come back.
 */
export function aheadAfter(q: QueueView, edit: QueueEdit, direction: 'undo' | 'redo'): Song[] {
  const [from, to] = direction === 'undo' ? [edit.after, edit.before] : [edit.before, edit.after];
  const out = [...without(to, playedSince(q, edit, from))];
  const live = ahead(q);
  const filler = direction === 'undo' && edit.after.length === 0 ? q.aiQueuedSongIds : undefined;
  const since = new Set(without(live, from).filter((s) => !filler?.has(s.id)));
  const have = new Set(out.map((s) => s.id));
  live.forEach((s, i) => {
    if (since.has(s) && !have.has(s.id)) out.splice(Math.min(i, out.length), 0, s);
  });
  return out;
}

/** The history after an edit that leaves `nextAhead` ahead: spread it into the same `set` as the edit. */
export function recordEdit(q: QueueView, label: string, nextAhead: Song[], added?: QueueEdit['added']):
  { queueUndo: QueueEdit[]; queueRedo: QueueEdit[] } {
  const current = q.playlist[q.currentSongIndex];
  if (!current) return { queueUndo: [], queueRedo: [] };
  // Older edits are brought up to now: clearing the queue also drops the songs already
  // played, and with them the way to tell what has played since.
  const older = (q.queueUndo ?? []).filter((e) => canApply(q, e)).map((e): QueueEdit => {
    if (e.anchorId === current.id) return e;
    return {
      ...e,
      before: without(e.before, playedSince(q, e, e.before)),
      after: without(e.after, playedSince(q, e, e.after)),
      anchorId: current.id,
    };
  });
  const edit: QueueEdit = { label, before: ahead(q), after: nextAhead, anchorId: current.id, shuffled: q.isShuffled, ...(added && { added }) };
  return { queueUndo: [...older, edit].slice(-QUEUE_HISTORY_MAX), queueRedo: [] };
}

/** The "added by you" tags after undoing or redoing an edit that added songs. */
export function tagsAfter(tags: Record<string, Tag>, edit: QueueEdit, direction: 'undo' | 'redo'): Record<string, Tag> {
  if (!edit.added) return tags;
  const next = { ...tags };
  for (const [id, had] of Object.entries(edit.added.had)) {
    const tag = direction === 'undo' ? had : edit.added.tag;
    if (tag) next[id] = tag;
    else delete next[id];
  }
  return next;
}
