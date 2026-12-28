import { afterEach, describe, expect, it, vi } from 'vitest';
import { continuation, cuesOf, replayRecipe, saveSet, type SavedSet, type SavedTrack } from '../sets';
import { findSongs, type LabSong } from '../crate';
import type { TransitionPlan } from '../plan';
import { saveVote, type LabVote } from '../votes';

const track = (patch: Partial<SavedTrack> = {}): SavedTrack => ({ id: 'a', title: 'T', artist: 'A', at: 0, ...patch });
const song = (id: string, artist: string, title: string): LabSong => ({ id, artist, title, duration: 200 });

describe('replayRecipe', () => {
  it('replays the recipe a track came in with', () => {
    expect(replayRecipe(track({ recipe: { exit: 'end', entry: 'first-drop', kill: 2 } }))).toEqual({ exit: 'end', entry: 'first-drop', kill: 2 });
  });

  it('falls back to the transition kind and length for sets saved before recipes', () => {
    expect(replayRecipe(track({ kind: 'chain', bars: 16 }))).toEqual({ kind: 'chain', bars: 16 });
    expect(replayRecipe(track({ kind: 'swap', bars: 8 }))).toEqual({ kind: 'swap', bars: 8 });
    expect(replayRecipe(track({ kind: 'playout', bars: 32 }))).toBeUndefined();
    expect(replayRecipe(track())).toBeUndefined();
  });
});

describe('cuesOf', () => {
  it('keeps where the transition sat on both bar grids', () => {
    const plan = { mode: 'dropchain', kind: 'swap', N: 8, S: 8, entryA: 96, cueB: 24, bass: 'swap', kill: 2, hold: 0, endA: 104, deB: 32, lift: null, breakdown: null, how: 'x' } as TransitionPlan;
    expect(cuesOf(plan)).toEqual({ kind: 'swap', entryA: 96, cueB: 24, N: 8, S: 8, kill: 2, bass: 'swap', endA: 104, deB: 32, hold: 0 });
    // a tempo jump keeps its tempos, so an offline render (#392) can play B at its own tempo
    const jump = { ...plan, kind: 'jump', jump: { fromBpm: 126, toBpm: 150, fadeB: 6 } } as TransitionPlan;
    expect(cuesOf(jump).jump).toEqual({ fromBpm: 126, toBpm: 150, fadeB: 6 });
  });
});

describe('findSongs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('finds a retagged song (new id) by artist and title in the crate, without the network', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const crate = [song('new1', 'it’s murph', 'High and I Like it'), song('b', 'Wuki', 'Moon')];
    const found = await findSongs(
      [
        { id: 'b', artist: 'Wuki', title: 'Moon' },
        { id: 'old1', artist: "It's Murph, Evalyn", title: 'High And I Like It' },
      ],
      crate,
    );
    expect(found.map((s) => s?.id)).toEqual(['b', 'new1']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('searches the library for a song outside the crate, and gives null when nothing matches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = url.includes('search3')
          ? { searchResult3: { song: url.includes('Afters') ? [{ id: 'n2', title: 'Afters', artist: 'BL3SS, Gravagerz', duration: 180 }] : [] } }
          : { error: { code: 70 } };
        return { ok: true, json: async () => ({ 'subsonic-response': body }) } as Response;
      }),
    );
    const found = await findSongs(
      [
        { id: 'gone', artist: 'BL3SS', title: 'Afters' },
        { id: 'gone2', artist: 'Nobody', title: 'Nothing' },
      ],
      [],
    );
    expect(found[0]?.id).toBe('n2');
    expect(found[1]).toBeNull();
  });
});

describe('continuation (#569)', () => {
  const mk = (id: string, day: number, ids: string[], patch: Partial<SavedSet> = {}): SavedSet => ({
    id,
    startedAt: new Date(Date.UTC(2026, 11, day)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, day)).toISOString(),
    setBpm: 128,
    mode: 'dropchain',
    tracks: ids.map((t, i) => track({ id: t, at: i * 180 })),
    ...patch,
  });
  const original = mk('orig', 1, ['a', 'b', 'c', 'd', 'e', 'f']);

  it('finds where a replay saved before replayOf stopped, from its tracklist', () => {
    const replay = mk('r1', 7, ['a', 'b', 'c']);
    replay.tracks[2].cues = { kind: 'chain', entryA: 64, cueB: 20, N: 16, S: 16, kill: 0, bass: 'swap', endA: 80, deB: 36, hold: 0 } as SavedTrack['cues'];
    expect(continuation(original, [original, replay])).toEqual({ from: 2, fromBar: 20, via: 'r1' });
  });

  it('follows the newest replay, through a continued one that names the set', () => {
    const first = mk('r1', 7, ['a', 'b', 'c']);
    const cont = mk('r2', 8, ['c', 'd', 'e'], { replayOf: 'orig' });
    expect(continuation(original, [original, first, cont])).toMatchObject({ from: 4, via: 'r2' });
  });

  it('has nothing to continue once a replay reached the last song', () => {
    const done = mk('r2', 8, ['d', 'e', 'f', 'x'], { replayOf: 'orig' });
    expect(continuation(original, [original, mk('r1', 7, ['a', 'b']), done])).toBeNull();
  });

  it('ignores sets that only share an opener, older sets, and replays of other sets', () => {
    const other = mk('other', 7, ['a', 'z', 'b']);
    const older = mk('old', 0, ['a', 'b']);
    const elsewhere = mk('r3', 8, ['a', 'b'], { replayOf: 'someone-else' });
    expect(continuation(original, [original, other, older, elsewhere])).toBeNull();
  });
});

describe('thumbs on the server', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("go along with the set, so the iPhone app knows them; this browser's copy stays as it was", () => {
    const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(new Response()));
    vi.stubGlobal('fetch', fetch);
    const flag = (a: string, b: string, thumb: 'up' | 'down') => saveVote({ id: a + b, at: '2026-12-27T20:00:00Z', kind: 'flag', a: { id: a, title: a, artist: 'x' }, b: { id: b, title: b, artist: 'x' }, setBpm: 126, thumb, tags: [], note: '' } as LabVote);
    flag('a', 'b', 'up');
    flag('b', 'c', 'down');
    flag('x', 'a', 'up');
    const set: SavedSet = { id: 'mh2abc9', startedAt: '2026-12-27T19:57:00Z', updatedAt: '2026-12-27T20:30:00Z', setBpm: 126, mode: 'dropchain', tracks: ['a', 'b', 'c', 'd'].map((id, i) => track({ id, at: i * 100 })) };
    saveSet(set);
    const sent = JSON.parse(String(fetch.mock.calls[0][1].body)) as SavedSet;
    expect(sent.tracks.map((t) => t.thumb)).toEqual([undefined, 'up', 'down', undefined]);
    expect(JSON.parse(localStorage.getItem('aidj:dj-lab:sets')!)[0].tracks[1].thumb).toBeUndefined();
  });
});
