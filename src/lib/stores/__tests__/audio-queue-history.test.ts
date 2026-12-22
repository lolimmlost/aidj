import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { QUEUE_HISTORY_MAX, historyLabels } from '@/lib/utils/queue-history';
import { useAudioStore } from '../audio';

const song = (id: string): Song => ({ id, name: id, title: id.toUpperCase(), artist: `artist ${id}`, albumId: 'al', duration: 200, track: 1, url: `/s/${id}` }) as Song;
const st = () => useAudioStore.getState();
const ids = () => st().playlist.map((s) => s.id).join('');
const playing = () => st().playlist[st().currentSongIndex]?.id;
/** Queue of one-letter songs, `at` playing. */
const queue = (letters: string, at = 0) => {
  st().setPlaylist([...letters].map(song));
  useAudioStore.setState({ currentSongIndex: at, repeatMode: 'off', aiDJEnabled: false, remoteDevice: null });
};

describe('undo and redo for the queue', () => {
  beforeEach(() => queue('abcde'));
  afterEach(() => vi.unstubAllGlobals());

  it('takes back and does again each kind of edit, in order', () => {
    st().removeFromQueue(2); // c
    st().reorderQueue(3, 1); // e to the front
    st().addToQueueNext([song('x')]);
    st().addToQueueEnd([song('y'), song('z')]);
    st().clearQueue();
    expect(ids()).toBe('a');
    expect(st().undoQueueEdit()).toBe('clearing Up next');
    expect(ids()).toBe('axebdyz');
    expect(st().undoQueueEdit()).toBe('adding 2 songs');
    expect(st().undoQueueEdit()).toBe('adding “X”');
    expect(st().undoQueueEdit()).toBe('moving “E”');
    expect(ids()).toBe('abde');
    expect(st().undoQueueEdit()).toBe('removing “C”');
    expect(ids()).toBe('abcde');
    expect(st().undoQueueEdit()).toBeNull();
    for (let i = 0; i < 4; i++) st().redoQueueEdit();
    expect(ids()).toBe('axebdyz');
    expect(st().redoQueueEdit()).toBe('clearing Up next');
    expect(ids()).toBe('a');
    expect(st().redoQueueEdit()).toBeNull();
  });

  it("doesn't bring back songs that played since, and never touches the one playing", () => {
    st().removeFromQueue(3); // d
    useAudioStore.setState({ currentSongIndex: 2 }); // b and c played on: c now
    st().undoQueueEdit();
    expect(playing()).toBe('c');
    expect(ids()).toBe('abcde');
    st().redoQueueEdit();
    expect(ids()).toBe('abce');
  });

  it('keeps songs the AI DJ added since, in their place', () => {
    st().removeFromQueue(4); // e
    const [a, ...rest] = st().playlist;
    useAudioStore.setState({ playlist: [a, song('q'), ...rest] }); // a drip pick, next
    st().undoQueueEdit();
    expect(ids()).toBe('aqbcde');
  });

  it('undoing a clear drops what the AI DJ filled the empty queue with, but not what you added', () => {
    st().clearQueue();
    useAudioStore.setState({ playlist: ['a', 'q', 'u'].map(song), aiQueuedSongIds: new Set(['q']) });
    st().undoQueueEdit();
    expect(ids()).toBe('abucde');
  });

  it("doesn't bring back a song something else took out since", () => {
    st().addToQueueNext([song('x')]);
    useAudioStore.setState({ playlist: [...'axbde'].map(song) }); // another device removed c
    st().undoQueueEdit();
    expect(ids()).toBe('abde');
    st().redoQueueEdit();
    expect(ids()).toBe('axbde');

    queue('abcde');
    st().removeFromQueue(4); // e
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    st().skipAutoplayedSong('c');
    st().undoQueueEdit();
    expect(ids()).toBe('abde');
  });

  it('undoing a clear keeps the songs you asked for with More like this', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ recommendations: ['m', 'n'].map(song) }) })));
    st().clearQueue();
    await st().nudgeMoreLikeThis();
    expect([...ids()].sort().join('')).toBe('amn');
    st().undoQueueEdit();
    expect([...ids()].sort().join('')).toBe('abcdemn');
    expect(ids().replace(/[mn]/g, '')).toBe('abcde');

    st().clearQueue();
    await st().nudgeMoreLikeThis();
    st().undoClearQueue(); // the web queue's own Undo
    expect([...ids()].sort().join('')).toBe('abcdemn');
  });

  it('undoes an edit made before a clear, after songs have played', () => {
    st().removeFromQueue(2); // c
    useAudioStore.setState({ currentSongIndex: 1 }); // b plays
    st().clearQueue(); // drops a, which played
    expect(ids()).toBe('b');
    st().undoQueueEdit();
    expect(ids()).toBe('bde');
    st().undoQueueEdit();
    expect(ids()).toBe('bcde');
  });

  it('a new edit ends redo', () => {
    st().removeFromQueue(1);
    st().undoQueueEdit();
    st().removeFromQueue(4);
    expect(st().redoQueueEdit()).toBeNull();
    expect(ids()).toBe('abcd');
  });

  it("can't undo an edit to a list you've left, or one shuffled since", () => {
    st().removeFromQueue(1);
    st().playSong('x', [song('x'), song('a'), song('y')]); // the new list has the old song in it
    expect(historyLabels(st())).toEqual({ undo: null, redo: null });
    expect(st().undoQueueEdit()).toBeNull();
    expect(ids()).toBe('xay');

    queue('abcde');
    st().removeFromQueue(1);
    st().toggleShuffle();
    const shuffled = ids();
    expect(historyLabels(st()).undo).toBeNull();
    expect(st().undoQueueEdit()).toBeNull();
    expect(ids()).toBe(shuffled);
  });

  it('puts the "Play next" tag back with the song', () => {
    st().addToQueueEnd([song('x')]);
    st().addToQueueNext([song('x')]);
    expect(st().userQueuedSongIds.x).toBe('next');
    st().undoQueueEdit();
    expect(st().userQueuedSongIds.x).toBe('end');
    st().undoQueueEdit();
    expect('x' in st().userQueuedSongIds).toBe(false);
    st().redoQueueEdit();
    expect(st().userQueuedSongIds.x).toBe('end');
  });

  it("the web queue's own Undo after Clear leaves nothing to undo twice", () => {
    st().clearQueue();
    st().undoClearQueue();
    expect(ids()).toBe('abcde');
    expect(historyLabels(st()).undo).toBeNull();
    st().clearQueue();
    st().undoQueueEdit();
    expect(st().lastClearedQueue).toBeNull(); // and the other way round
  });

  it('works with the same song queued twice', () => {
    st().addToQueueEnd([song('b')]);
    expect(ids()).toBe('abcdeb');
    st().removeFromQueue(1);
    expect(ids()).toBe('acdeb');
    st().undoQueueEdit();
    expect(ids()).toBe('abcdeb');
    st().undoQueueEdit();
    expect(ids()).toBe('abcde');
  });

  it("doesn't count removing a song that already played, or the one playing", () => {
    useAudioStore.setState({ currentSongIndex: 2 });
    st().removeFromQueue(0);
    st().removeFromQueue(st().currentSongIndex);
    expect(st().queueUndo).toHaveLength(0);
  });

  describe('on repeat all, where the songs before the one playing come round again', () => {
    beforeEach(() => {
      queue('abcde', 2); // c plays, then d e a b
      useAudioStore.setState({ repeatMode: 'all' });
    });

    it('removing one is an edit like any other: taken back in its place, before older ones', () => {
      st().removeFromQueue(4); // e
      st().removeFromQueue(1); // b
      expect(ids()).toBe('acd');
      expect(historyLabels(st()).undo).toBe('removing “B”');
      expect(st().undoQueueEdit()).toBe('removing “B”');
      expect([ids(), playing()]).toEqual(['abcd', 'c']);
      expect(st().redoQueueEdit()).toBe('removing “B”');
      expect([ids(), playing()]).toEqual(['acd', 'c']);
      st().undoQueueEdit();
      expect(st().undoQueueEdit()).toBe('removing “E”');
      expect([ids(), playing()]).toEqual(['abcde', 'c']);
    });

    it('also the first song, and after the list has gone round', () => {
      st().removeFromQueue(0); // a
      st().removeFromQueue(0); // b
      expect([ids(), playing()]).toEqual(['cde', 'c']);
      useAudioStore.setState({ currentSongIndex: 1 }); // d
      st().undoQueueEdit();
      st().undoQueueEdit();
      expect([ids(), playing()]).toEqual(['abcde', 'd']);
      st().removeFromQueue(1); // b again
      useAudioStore.setState({ currentSongIndex: 0 }); // a, on the next lap: b's place is next now
      st().undoQueueEdit();
      expect([ids(), playing()]).toEqual(['abcde', 'a']);
    });
  });

  it('remembers a limited number of edits', () => {
    for (let i = 0; i < QUEUE_HISTORY_MAX + 5; i++) st().addToQueueEnd([song(`n${i}`)]);
    expect(st().queueUndo).toHaveLength(QUEUE_HISTORY_MAX);
  });
});
