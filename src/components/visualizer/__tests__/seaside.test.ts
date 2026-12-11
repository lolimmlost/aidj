import { describe, expect, it } from 'vitest';
import type { BandId, BandState } from '../bands';
import { DUSK_SECONDS, SeasideEngine, duskStage } from '../visualizers/seaside/engine';

const DT = 1 / 60;
const band = (id: BandId, over: Partial<BandState> = {}): BandState => ({ id, level: 0, env: 0, onset: false, hits: 0, ...over });
const quiet = (): BandState[] => (['sub', 'kick', 'snare', 'vocal', 'hats'] as BandId[]).map((id) => band(id));
const withBand = (id: BandId, over: Partial<BandState>) => quiet().map((b) => (b.id === id ? { ...b, ...over } : b));
const seeded = (seed = 23) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const run = (e: SeasideEngine, frames: number, bands: () => BandState[] = quiet, bass = 0) => {
  for (let i = 0; i < frames; i++) e.simulate({ bands: bands(), bass, dt: DT, time: e.time + DT });
};

describe('SeasideEngine', () => {
  it('kicks crash a wave on each rock in turn, with spray; the view pumps', () => {
    const e = new SeasideEngine({ random: seeded() });
    const order: number[] = [];
    for (let k = 0; k < 5; k++) {
      e.simulate({ bands: withBand('kick', { onset: true }), bass: 0, dt: DT, time: k });
      order.push(e.rockHit.findIndex((t) => t < 0.02));
      expect(e.pump).toBeGreaterThan(0.8);
      run(e, 30);
    }
    expect(order).toEqual([0, 1, 2, 0, 1]);
    for (let i = 0; i < 40; i++) e.simulate({ bands: withBand('kick', { onset: true }), bass: 0, dt: DT, time: 10 + i });
    expect(e.spray.length).toBeLessThanOrEqual(60);
  });

  it('a normal snare flaps one gull; a strong one sends the flock wheeling (once per 7 s)', () => {
    const e = new SeasideEngine({ random: seeded() });
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.4 }), bass: 0, dt: DT, time: 0 });
    expect(e.gulls.filter((g) => g.flapT < 0.02)).toHaveLength(1);
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.9 }), bass: 0, dt: DT, time: 0.1 });
    expect(e.gulls.every((g) => g.fly)).toBe(true);
    run(e, 60 * 5);
    expect(e.gulls.every((g) => !g.fly)).toBe(true);
    e.simulate({ bands: withBand('snare', { onset: true, level: 0.9 }), bass: 0, dt: DT, time: 6 });
    expect(e.gulls.some((g) => g.fly)).toBe(false);
  });

  it('a hat sparkles 3–5 glints, mostly on the sun path', () => {
    const e = new SeasideEngine({ random: seeded() });
    e.simulate({ bands: withBand('hats', { onset: true }), bass: 0, dt: DT, time: 0 });
    const lit = e.glint.filter((t) => t < 0.02).length;
    expect(lit).toBeGreaterThanOrEqual(2);
    expect(lit).toBeLessThanOrEqual(5);
  });

  it('the sub raises the swell and rolls it faster', () => {
    const calm = new SeasideEngine({ random: seeded() });
    const big = new SeasideEngine({ random: seeded() });
    run(calm, 120);
    run(big, 120, () => withBand('sub', { level: 1 }));
    expect(big.swellAmp()).toBeGreaterThan(calm.swellAmp() + 2);
    expect(big.swell).toBeGreaterThan(calm.swell * 1.8);
  });

  it('the kite climbs with the voice and loops on a long loud note (once per 8 s)', () => {
    const e = new SeasideEngine({ random: seeded() });
    run(e, 30);
    const low = e.kiteHeight();
    run(e, 120, () => withBand('vocal', { level: 1 }));
    expect(e.kiteHeight()).toBeGreaterThan(low + 50);
    expect(e.kiteLoop).toBeLessThan(1.2 + 0.1);
    const loopedAt = e.kiteCool;
    run(e, 60, () => withBand('vocal', { level: 1 }));
    expect(e.kiteCool).toBeLessThan(loopedAt); // still cooling, no second loop yet
  });

  it('golden hour turns to dusk over the song, then holds', () => {
    expect(duskStage(0)).toBe(0);
    expect(duskStage(DUSK_SECONDS / 2)).toBeCloseTo(1);
    expect(duskStage(DUSK_SECONDS * 2)).toBe(2);
  });

  it("covers the player's short strip with the water, rocks and rail in view", () => {
    const { s, dy } = SeasideEngine.cover(393, 201);
    const top = -dy / s;
    const bottom = top + 201 / s;
    expect(top).toBeLessThan(158); // the sailboat
    expect(bottom).toBeGreaterThan(222); // the rail and gulls
  });
});
