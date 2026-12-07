import { describe, expect, it } from 'vitest';
import { LabEngine } from '../engine';
import type { LabSong } from '../crate';

const song = (id: string): LabSong => ({ id, title: id, artist: 'x', duration: 200 });

/** Drive the private loop cursor the way maybeAutoLock does, with `now` playing. */
function looping(ids: string[]) {
  const e = new LabEngine();
  const songs = ids.map(song);
  const inner = e as unknown as {
    replayQueue: { song: LabSong }[];
    replayCursor: number;
    skipped: Set<string>;
    snap: ReturnType<LabEngine['getSnapshot']>;
    nextLoopEntry(): { song: LabSong } | null;
  };
  inner.replayQueue = songs.map((s) => ({ song: s }));
  inner.replayCursor = 1;
  inner.snap = { ...inner.snap, replay: { name: 'demo', songIds: ids, loop: true, entries: songs.map((s) => ({ song: s })) } };
  const next = (nowId: string) => {
    inner.snap = { ...inner.snap, now: { song: song(nowId), analysis: {} as never, rate: 1, floorBar: 0 } };
    return inner.nextLoopEntry()?.song.id ?? null;
  };
  return { inner, next };
}

describe('looping replay', () => {
  it('goes round the set and back into the opener', () => {
    const { next } = looping(['a', 'b', 'c']);
    expect(next('a')).toBe('b');
    expect(next('b')).toBe('c');
    expect(next('c')).toBe('a');
    expect(next('a')).toBe('b');
  });

  it('leaves out a song that failed, from then on', () => {
    const { inner, next } = looping(['a', 'b', 'c']);
    inner.skipped.add('b');
    expect(next('a')).toBe('c');
    expect(next('c')).toBe('a');
    expect(next('a')).toBe('c');
  });

  it('never picks the song that is playing, and gives up when nothing else is left', () => {
    const { inner, next } = looping(['a', 'b']);
    inner.skipped.add('b');
    expect(next('a')).toBeNull();
  });
});
