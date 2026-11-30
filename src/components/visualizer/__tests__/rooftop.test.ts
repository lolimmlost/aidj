import { describe, expect, it } from 'vitest';
import type { BandId, BandState } from '../bands';
import { DAWN_SECONDS, RooftopEngine, dawnStage } from '../visualizers/rooftop/engine';

const DT = 1 / 60;
const band = (id: BandId, over: Partial<BandState> = {}): BandState => ({ id, level: 0, env: 0, onset: false, hits: 0, ...over });
const quiet = (): BandState[] => (['sub', 'kick', 'snare', 'vocal', 'hats'] as BandId[]).map((id) => band(id));
const withBand = (id: BandId, over: Partial<BandState>) => quiet().map((b) => (b.id === id ? { ...b, ...over } : b));
const seeded = (seed = 11) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const run = (e: RooftopEngine, frames: number, bands: () => BandState[] = quiet, bass = 0) => {
  for (let i = 0; i < frames; i++) e.simulate({ bands: bands(), bass, dt: DT, time: e.time + DT });
};

describe('RooftopEngine', () => {
  it('hats make the pigeons peck in a cascade along the ledge', () => {
    const e = new RooftopEngine({ random: seeded() });
    const order: number[] = [];
    for (let k = 0; k < 12; k++) {
      e.simulate({ bands: withBand('hats', { onset: true }), bass: 0, dt: DT, time: k });
      order.push(e.birds.findIndex((b) => b.peckT < 0.02));
      run(e, 20);
    }
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1]);
  });

  it('a normal snare makes one pigeon flap; a strong one sends the flock up (once per 7 s)', () => {
    const e = new RooftopEngine({ random: seeded() });
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.5 }), bass: 0, dt: DT, time: 0 });
    expect(e.birds.filter((b) => b.hopT < 0.02)).toHaveLength(1);
    expect(e.birds.some((b) => b.fly)).toBe(false);
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.9 }), bass: 0, dt: DT, time: 0.1 });
    expect(e.birds.every((b) => b.fly)).toBe(true);
    run(e, 60 * 4); // they land again
    expect(e.birds.every((b) => !b.fly)).toBe(true);
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.9 }), bass: 0, dt: DT, time: 5 });
    expect(e.birds.some((b) => b.fly)).toBe(false); // still cooling down → just a flap
    run(e, 60 * 3);
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.9 }), bass: 0, dt: DT, time: 9 });
    expect(e.birds.every((b) => b.fly)).toBe(true);
  });

  it('kicks thump the AC units in turn and puff steam; the view pumps', () => {
    const e = new RooftopEngine({ random: seeded() });
    e.simulate({ bands: withBand('kick', { onset: true }), bass: 0, dt: DT, time: 0 });
    expect(e.acHit[0]).toBeLessThan(0.02);
    expect(e.puffs).toHaveLength(1);
    expect(e.pump).toBeGreaterThan(0.8);
    run(e, 10);
    e.simulate({ bands: withBand('kick', { onset: true }), bass: 0, dt: DT, time: 1 });
    expect(e.acHit[1]).toBeLessThan(0.02);
    for (let i = 0; i < 30; i++) e.simulate({ bands: withBand('kick', { onset: true }), bass: 0, dt: DT, time: 2 + i });
    expect(e.puffs.length).toBeLessThanOrEqual(10);
  });

  it('the sub lights more skyline windows', () => {
    const e = new RooftopEngine({ random: seeded() });
    run(e, 60);
    const calm = e.litFraction();
    run(e, 120, () => withBand('sub', { level: 1 }));
    expect(e.litFraction()).toBeGreaterThan(calm + 0.6);
  });

  it('a long loud vocal blows one shirt away, and it comes back', () => {
    const e = new RooftopEngine({ random: seeded() });
    run(e, 120, () => withBand('vocal', { level: 1 }));
    expect(e.shirts.filter((s) => s.gone > 0)).toHaveLength(1);
    run(e, 60 * 13);
    expect(e.shirts.every((s) => s.gone === 0)).toBe(true);
  });

  it('dawn goes from pre-dawn to morning over the song, then holds', () => {
    expect(dawnStage(0)).toBe(0);
    expect(dawnStage(DAWN_SECONDS / 2)).toBeCloseTo(1);
    expect(dawnStage(DAWN_SECONDS * 3)).toBe(2);
    const e = new RooftopEngine({ random: seeded() });
    run(e, 120);
    expect(e.played).toBeCloseTo(2, 1);
  });

  it("covers the player's short strip with the laundry line, pigeons and AC units in view", () => {
    const { s, dy } = RooftopEngine.cover(393, 201);
    const top = -dy / s;
    const bottom = top + 201 / s;
    expect(top).toBeLessThan(156); // laundry line
    expect(bottom).toBeGreaterThan(228); // AC units
  });
});
