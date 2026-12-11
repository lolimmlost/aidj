import { describe, expect, it } from 'vitest';
import type { BandId, BandState } from '../bands';
import { SpaceFlightEngine } from '../visualizers/space-flight/engine';
import { SeasideEngine } from '../visualizers/seaside/engine';
import { RooftopEngine } from '../visualizers/rooftop/engine';
import { LaundromatEngine } from '../visualizers/laundromat/engine';

// Settings → Low motion: the scenes hold the camera still (no kick pump, shake, flash, rings,
// bursts); Space Flight drifts instead of flying. Characters still react.
const DT = 1 / 60;
const band = (id: BandId, over: Partial<BandState> = {}): BandState => ({ id, level: 0, env: 0, onset: false, hits: 0, ...over });
const quiet = (): BandState[] => (['sub', 'kick', 'snare', 'vocal', 'hats'] as BandId[]).map((id) => band(id));
const withHit = (...ids: BandId[]) => quiet().map((b) => (ids.includes(b.id) ? { ...b, onset: true, env: 1, level: 0.9 } : b));
const seeded = (seed = 7) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

/** A fake 2D context that records the paint's zoom. */
function scaleOf(paint: (ctx: CanvasRenderingContext2D) => void): number {
  let z = 1;
  const ctx = new Proxy({}, {
    get: (_t, k) => (k === 'scale' ? (x: number) => { z = x; } : k === 'canvas' ? {} : () => {}),
    set: () => true,
  }) as unknown as CanvasRenderingContext2D;
  paint(ctx);
  return z;
}

describe('low motion', () => {
  it('Space Flight: a kick and a snare move nothing but the comet, and the flight is a drift', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.lowMotion = true;
    for (let i = 0; i < 30; i++) e.simulate({ bands: quiet(), bass: 0, dt: DT, time: i * DT });
    e.simulate({ bands: withHit('kick', 'snare', 'sub'), bass: 0, dt: DT, time: 1 });
    expect(e.pump).toBe(0);
    expect(e.shake).toBe(0);
    expect(e.flash).toBe(0);
    expect(e.rings).toHaveLength(0);
    expect(e.speed).toBeLessThan(0.15);
    expect(e.comets).toHaveLength(1); // the snare still shows, slowly
    expect(Math.abs(e.comets[0].vx)).toBeLessThan(90);
    e.boostNow();
    e.simulate({ bands: quiet(), bass: 0, dt: DT, time: 1.1 });
    expect(e.speed).toBeLessThan(0.15);
  });

  it('Space Flight without low motion still punches (control)', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.simulate({ bands: withHit('kick'), bass: 0, dt: DT, time: 0 });
    expect(e.pump).toBeGreaterThan(0.8);
  });

  it.each([
    ['seaside', () => new SeasideEngine({ random: seeded() })],
    ['rooftop', () => new RooftopEngine({ random: seeded() })],
    ['laundromat', () => new LaundromatEngine({ random: seeded() })],
  ])('%s: the kick pump zooms the view, but not in low motion', (_n, make) => {
    const e = make();
    e.simulate({ bands: withHit('kick'), bass: 0.5, dt: DT, time: 0 });
    // paint needs an art canvas; give it a stand-in so only the transform runs
    (e as unknown as { art: object }).art = {};
    const painted = (lm: boolean) => {
      e.lowMotion = lm;
      return scaleOf((ctx) => e.paint(ctx, 393, 852));
    };
    expect(painted(false)).toBeGreaterThan(1.01);
    expect(painted(true)).toBe(1);
  });
});

