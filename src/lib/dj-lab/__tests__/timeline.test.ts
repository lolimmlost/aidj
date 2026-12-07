import { describe, expect, it } from 'vitest';
import type { LabSong } from '../crate';
import type { EngineSnapshot } from '../engine';
import { timelineFromEntries, timelineFromSnap } from '../timeline';

const song = (id: string, duration = 240): LabSong => ({ id, title: id.toUpperCase(), artist: 'x', duration });

const base: EngineSnapshot = {
  status: 'playing',
  setBpm: 126,
  mode: 'dropchain',
  autoLock: true,
  history: [],
  choices: {},
  pinned: [],
  defaults: {} as never,
  queue: [],
};

const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => song(id));
const loopReplay = {
  name: 'Demo',
  songIds: ['a', 'b', 'c', 'd'],
  loop: true,
  entries: [{ song: a }, { song: b, recipe: { kind: 'chain' as const, bars: 16 } }, { song: c, recipe: { kind: 'swap' as const, bars: 8 } }, { song: d }],
};
const now = (s: LabSong) => ({ song: s, analysis: { duration: 252 } as never, rate: 1.05, floorBar: 0 });

describe('timelineFromSnap', () => {
  it('lays out played, playing, locked and the rest of a loop, back into the opener', () => {
    const snap: EngineSnapshot = {
      ...base,
      replay: loopReplay,
      history: [
        { song: a, at: 10 },
        { song: b, at: 190, plan: { kind: 'chain', N: 16 } as never },
      ],
      now: now(b),
      next: { song: c, state: 'locked', notes: [], plan: { kind: 'swap', N: 8 } as never },
    };
    const t = timelineFromSnap(snap);
    expect(t.items.map((i) => `${i.song.id}:${i.state}`)).toEqual(['a:played', 'b:now', 'c:next', 'd:upcoming', 'a:upcoming', 'b:upcoming']);
    expect(t.items[0].seconds).toBe(180);
    expect(t.items[1].seconds).toBeCloseTo(240);
    expect(t.items[1]).toMatchObject({ inKind: 'chain', inBars: 16, planned: true });
    expect(t.items[2]).toMatchObject({ inKind: 'swap', inBars: 8, nextState: 'locked', planned: true });
    expect(t.items[4]).toMatchObject({ loopsBack: true });
    expect(t.loop).toBe(true);
    expect(t.lap).toBe(1);
  });

  it('counts laps by how often the opener has played', () => {
    const snap: EngineSnapshot = {
      ...base,
      replay: loopReplay,
      history: [a, b, c, d, a].map((s, i) => ({ song: s, at: i * 200 })),
      now: now(a),
    };
    const t = timelineFromSnap(snap);
    expect(t.lap).toBe(2);
    expect(t.items.slice(-3).map((i) => i.song.id)).toEqual(['b', 'c', 'd']);
  });

  it('shows the queue after the locked song when there is no replay', () => {
    const snap: EngineSnapshot = { ...base, history: [{ song: a, at: 0 }], now: now(a), next: { song: b, state: 'loading', notes: [] }, queue: [c, d] };
    expect(timelineFromSnap(snap).items.map((i) => i.state)).toEqual(['now', 'next', 'upcoming', 'upcoming']);
  });

  it('a plain replay lists only what has not played yet', () => {
    const snap: EngineSnapshot = {
      ...base,
      replay: { ...loopReplay, loop: undefined },
      history: [{ song: a, at: 0 }],
      now: now(a),
      next: { song: b, state: 'locked', notes: [] },
    };
    expect(timelineFromSnap(snap).items.map((i) => i.song.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('timelineFromEntries', () => {
  it('previews a set with its planned transitions', () => {
    const t = timelineFromEntries(loopReplay.entries, 126, true);
    expect(t.items.map((i) => [i.song.id, i.inKind ?? '-', i.planned])).toEqual([
      ['a', '-', false],
      ['b', 'chain', true],
      ['c', 'swap', true],
      ['d', '-', false],
    ]);
  });
});
