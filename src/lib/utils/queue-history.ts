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
  /**
   * On repeat all, it removed a song from before the one playing (which comes round again): that
   * song, and the one it came after. The songs ahead are the same on both sides then.
   */
  earlier?: { song: Song; after: string | null };
}

export interface QueueView {
  playlist: Song[];
  currentSongIndex: number;
  isShuffled: boolean;
  aiQueuedSongIds?: Set<string>;
  /** The AI DJ's songs you asked for yourself, with More like this. */
  nudgedSongIds?: Set<string>;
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
 * since stays: songs that played, or that something else took out (another device, Not for me),
 * don't come back, and songs added since (AI DJ picks) keep their place.
 * Except after a clear: what the AI DJ put in the emptied queue by itself goes when your songs
 * come back. What you asked it for stays.
 */
export function aheadAfter(q: QueueView, edit: QueueEdit, direction: 'undo' | 'redo'): Song[] {
  const [from, to] = direction === 'undo' ? [edit.after, edit.before] : [edit.before, edit.after];
  const live = ahead(q);
  const played = playedSince(q, edit, from);
  const gone = without(without(from, played), live);
  const out = [...without(without(to, played), gone)];
  const filler = direction === 'undo' && edit.after.length === 0;
  const since = new Set(without(live, from).filter((s) => !(filler && q.aiQueuedSongIds?.has(s.id) && !q.nudgedSongIds?.has(s.id))));
  const have = new Set(out.map((s) => s.id));
  live.forEach((s, i) => {
    if (since.has(s) && !have.has(s.id)) out.splice(Math.min(i, out.length), 0, s);
  });
  return out;
}

/** The queue once an edit has been taken back or done again. */
export function queueAfter(q: QueueView, edit: QueueEdit, direction: 'undo' | 'redo'): Pick<QueueView, 'playlist' | 'currentSongIndex'> {
  const { playlist, currentSongIndex: cur } = q;
  if (!edit.earlier) return { playlist: [...playlist.slice(0, cur + 1), ...aheadAfter(q, edit, direction)], currentSongIndex: cur };
  const { song, after } = edit.earlier;
  if (direction === 'undo') {
    const at = after === null ? 0 : playlist.findIndex((s) => s.id === after) + 1; // that one gone too: first
    return { playlist: [...playlist.slice(0, at), song, ...playlist.slice(at)], currentSongIndex: at <= cur ? cur + 1 : cur };
  }
  const at = playlist.findIndex((s, i) => s.id === song.id && i !== cur);
  if (at < 0) return { playlist, currentSongIndex: cur };
  return { playlist: playlist.filter((_, i) => i !== at), currentSongIndex: at < cur ? cur - 1 : cur };
}

/** The history after an edit that leaves `nextAhead` ahead: spread it into the same `set` as the edit. */
export function recordEdit(q: QueueView, label: string, nextAhead: Song[], { added, earlier }: Pick<QueueEdit, 'added' | 'earlier'> = {}):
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
  const edit: QueueEdit = { label, before: ahead(q), after: nextAhead, anchorId: current.id, shuffled: q.isShuffled, ...(added && { added }), ...(earlier && { earlier }) };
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
