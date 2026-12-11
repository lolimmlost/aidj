import { describe, expect, it } from 'vitest';
import type { BandId, BandState } from '../bands';
import { ART_H, ART_W, FOCUS_Y, LaundromatEngine, WASH_DY, catFrame, washerFrame } from '../visualizers/laundromat/engine';

const DT = 1 / 60;
const band = (id: BandId, over: Partial<BandState> = {}): BandState => ({ id, level: 0, env: 0, onset: false, hits: 0, ...over });
const quiet = (): BandState[] => (['sub', 'kick', 'snare', 'vocal', 'hats'] as BandId[]).map((id) => band(id));
const withBand = (id: BandId, over: Partial<BandState>) => quiet().map((b) => (b.id === id ? { ...b, ...over } : b));
const seeded = (seed = 7) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const run = (e: LaundromatEngine, frames: number, bands: () => BandState[] = quiet, bass = 0) => {
  for (let i = 0; i < frames; i++) e.simulate({ bands: bands(), bass, dt: DT, time: e.time + DT });
};

describe('LaundromatEngine', () => {
  it('kicks jolt the washers one after another, left to right, and wrap', () => {
    const e = new LaundromatEngine({ random: seeded() });
    const hitOrder: number[] = [];
    for (let k = 0; k < 7; k++) {
      e.simulate({ bands: withBand('kick', { onset: true }), bass: 0, dt: DT, time: k });
      hitOrder.push(e.washHit.findIndex((t) => t < 0.02));
      run(e, 30);
    }
    expect(hitOrder).toEqual([0, 1, 2, 3, 4, 0, 1]);
    expect(e.kickCount).toBe(7);
  });

  it('a washer plays wind-up, hit, settle, then spins idle again', () => {
    expect([0.01, 0.05, 0.12, 0.18, 0.25].map((t) => washerFrame(t, 0, 0))).toEqual([4, 5, 6, 7, 8]);
    expect(washerFrame(1, 0.5, 0)).toBeLessThan(4);
    expect(WASH_DY[5]).toBe(-2); // the hit frame lifts the body (and its water) 2 px
  });

  it('water follows the sub but stays two-thirds full until a surge', () => {
    const e = new LaundromatEngine({ random: seeded() });
    run(e, 120, () => withBand('sub', { level: 1 }));
    expect(e.waterLevel(2)).toBe(3);
    e.simulate({ bands: withBand('sub', { level: 1, env: 1, onset: true }), bass: 0, dt: DT, time: 3 });
    expect(e.foamT).toBeLessThan(0.05);
    expect(e.waterLevel(2)).toBe(5);
  });

  it('foam surges at most once every 6 s', () => {
    const e = new LaundromatEngine({ random: seeded() });
    run(e, 120, () => withBand('sub', { level: 1 }));
    let surges = 0;
    for (let i = 0; i < 300; i++) {
      const before = e.foamT;
      e.simulate({ bands: withBand('sub', { level: 1, env: 1, onset: i % 30 === 0 }), bass: 0, dt: DT, time: 2 + i * DT });
      if (e.foamT < before) surges++;
    }
    expect(surges).toBe(1);
  });

  it('the bass spins the dryers faster', () => {
    const calm = new LaundromatEngine({ random: seeded() });
    const heavy = new LaundromatEngine({ random: seeded() });
    run(calm, 60);
    run(heavy, 60, quiet, 1);
    expect(heavy.dryPhase).toBeGreaterThan(calm.dryPhase * 5);
  });

  it('a snare spits a coin that lands and bounces; never more than 8', () => {
    const e = new LaundromatEngine({ random: seeded() });
    e.simulate({ bands: withBand('snare', { onset: true }), bass: 0, dt: DT, time: 0 });
    expect(e.coins).toHaveLength(1);
    expect(e.machineT).toBeLessThan(0.02);
    run(e, 40);
    expect(e.coins[0].y).toBeLessThanOrEqual(181 + 36);
    for (let i = 0; i < 20; i++) e.simulate({ bands: withBand('snare', { onset: true }), bass: 0, dt: DT, time: 1 + i });
    expect(e.coins.length).toBeLessThanOrEqual(8);
  });

  it('a hat flickers one or two tubes', () => {
    const e = new LaundromatEngine({ random: seeded() });
    e.simulate({ bands: withBand('hats', { onset: true }), bass: 0, dt: DT, time: 0 });
    const lit = e.tubeT.filter((t) => t < 0.05).length;
    expect(lit).toBeGreaterThanOrEqual(1);
    expect(lit).toBeLessThanOrEqual(2);
  });

  it('the cat wakes with the vocal: tail, then sits, then sings on a long loud note', () => {
    const e = new LaundromatEngine({ random: seeded() });
    run(e, 30);
    expect(catFrame({ sit: e.catSit, vox: e.vox, voxHigh: e.voxHigh, earT: e.earT }, 0)).toBeLessThan(2);
    run(e, 30, () => withBand('vocal', { level: 0.4 }));
    expect(catFrame({ sit: e.catSit, vox: e.vox, voxHigh: e.voxHigh, earT: e.earT }, 0)).toBeGreaterThanOrEqual(4);
    run(e, 90, () => withBand('vocal', { level: 0.95 }));
    expect(catFrame({ sit: e.catSit, vox: e.vox, voxHigh: e.voxHigh, earT: e.earT }, 0)).toBeGreaterThanOrEqual(10);
  });

  it('covers a short strip while keeping the washers and dryers in view', () => {
    const { s, dy } = LaundromatEngine.cover(393, 201);
    const top = -dy / s;
    const bottom = top + 201 / s;
    expect(top).toBeLessThan(108); // washer bodies start at y 108
    expect(bottom).toBeGreaterThan(178); // dryers end at y 178
    const full = LaundromatEngine.cover(393, 852);
    expect(full.dh).toBeGreaterThanOrEqual(852);
    expect(ART_W).toBe(160);
    expect(ART_H).toBe(288);
    expect(FOCUS_Y).toBe(145);
  });
});
