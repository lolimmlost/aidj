// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BandId, BandState } from '@/components/visualizer/bands';
import { Hits } from '../hits';
import { LONGEST, MOST, Sleeves } from '../sleeves';

const detach = vi.hoisted(() => vi.fn());
vi.mock('@/components/visualizer/kick-worklet-node', () => ({ attachKickWorklet: vi.fn(async () => ({ tune: () => undefined, detach })) }));
import { closeVisuals, openVisuals, type Played } from '../open';

const bands = (hit: BandId[] = [], level = 0.5): BandState[] =>
  (['sub', 'kick', 'snare', 'vocal', 'hats'] as BandId[]).map((id) => ({ id, level, env: 0, hits: 0, onset: hit.includes(id) }));
const dt = 1 / 60;
const run = (hits: Hits, sec: number, hit: BandId[] = [], each = (_: ReturnType<Hits['next']>) => {}) => {
  for (let i = 0; i < sec * 60; i++) each(hits.next(bands(i === 0 ? hit : []), dt));
};

describe('what the scene hears', () => {
  it('a kick after a break is a drop, one in a groove is not', () => {
    const hits = new Hits();
    const dropped: boolean[] = [];
    for (let i = 0; i < 16; i++) run(hits, 0.5, ['kick'], (m) => dropped.push(m.dropped));
    expect(dropped).not.toContain(true);
    run(hits, 5);
    expect(hits.next(bands(['kick']), dt).dropped).toBe(true);
  });
});

describe('Sleeves', () => {
  const scene = () => {
    const hits = new Hits();
    const s = new Sleeves(true, () => 0.4);
    s.move(hits.next(bands(), dt), 1280, 720);
    return { s, hits };
  };

  it('opens with a full table and a snare starts the next run', () => {
    const { s, hits } = scene();
    expect(s.runs).toHaveLength(8);
    run(hits, 1, [], (m) => s.move(m, 1280, 720));
    const top = s.runs.at(-1);
    s.move(hits.next(bands(['snare']), dt), 1280, 720);
    expect(s.runs.at(-1)).not.toBe(top);
  });

  it('never grows without end, however long the set', () => {
    const { s, hits } = scene();
    for (let i = 0; i < 600; i++) run(hits, 0.5, ['kick', 'snare', 'hats', 'sub'], (m) => s.move(m, 1280, 720));
    expect(s.runs.length).toBeLessThanOrEqual(MOST);
    expect(Math.max(...s.runs.map((r) => r.sheets.length))).toBeLessThanOrEqual(LONGEST);
    expect(s.runs.flatMap((r) => r.sheets).every((x) => Number.isFinite(x.x + x.y + x.size + x.angle))).toBe(true);
  });

  it('deals sleeves to a finger', () => {
    const { s, hits } = scene();
    for (let i = 0; i <= 60; i++) s.move({ ...hits.next(bands(), dt), finger: { x: 300 + i * 8, y: 360 } }, 1280, 720);
    const end = s.runs.at(-1)!.sheets.at(-1)!;
    expect(Math.abs(end.x - (780 - 640))).toBeLessThan(60);
    expect(Math.abs(end.y)).toBeLessThan(60);
  });
});

describe('opening and closing', () => {
  const release = vi.fn();
  const engine = { getSnapshot: () => ({}), tapOutput: () => ({ node: { fftSize: 2048 }, release }) } as unknown as Played;
  beforeEach(() => void vi.clearAllMocks());
  afterEach(() => { closeVisuals(); vi.unstubAllGlobals(); });

  it('leaves nothing behind, whichever way it closes', async () => {
    for (const leave of [closeVisuals, () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), () => window.dispatchEvent(new Event('pagehide'))]) {
      vi.clearAllMocks();
      const before = document.body.childElementCount;
      expect(openVisuals(engine, false)).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(document.body.childElementCount).toBe(before + 1);
      leave();
      expect(document.body.childElementCount).toBe(before);
      expect(release).toHaveBeenCalledTimes(1);
      expect(detach).toHaveBeenCalledTimes(1);
    }
  });

  it('opens once: a second time replaces the first', () => {
    const before = document.body.childElementCount;
    openVisuals(engine, false);
    openVisuals(engine, false);
    expect(document.body.childElementCount).toBe(before + 1);
  });

  it('says so when nothing plays or the window is blocked', () => {
    expect(openVisuals({ ...engine, tapOutput: () => null }, false)).toBe(false);
    vi.stubGlobal('open', () => null);
    expect(openVisuals(engine, true)).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
