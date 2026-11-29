import { describe, expect, it } from 'vitest';
import type { BandId, BandState } from '../bands';
import { ART_W, PALETTE_RGB, SpaceFlightEngine, paletteIndex } from '../visualizers/space-flight/engine';

const DT = 1 / 60;
const band = (id: BandId, over: Partial<BandState> = {}): BandState => ({ id, level: 0, env: 0, onset: false, hits: 0, ...over });
const quiet = (): BandState[] => (['sub', 'kick', 'snare', 'vocal', 'hats'] as BandId[]).map((id) => band(id));
const withHit = (id: BandId, over: Partial<BandState> = {}) => quiet().map((b) => (b.id === id ? { ...b, onset: true, env: 1, level: 0.8, ...over } : b));

/** A seeded random so runs repeat. */
const seeded = (seed = 7) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

const run = (e: SpaceFlightEngine, frames: number, bands: () => BandState[] = quiet, bass = 0) => {
  for (let i = 0; i < frames; i++) e.simulate({ bands: bands(), bass, dt: DT, time: i * DT });
};

describe('SpaceFlightEngine', () => {
  it('a kick pumps the frame, sends a shockwave ring and a speed burst', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    run(e, 30);
    const cruise = e.speed;
    e.simulate({ bands: withHit('kick'), bass: 0, dt: DT, time: 1 });
    expect(e.pump).toBeGreaterThan(0.8);
    expect(e.rings).toHaveLength(1);
    expect(e.speed).toBeGreaterThan(cruise + 0.4);
    expect(e.kickCount).toBe(1);
  });

  it('the pump falls away within a beat (gone by ~0.35 s)', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.simulate({ bands: withHit('kick'), bass: 0, dt: DT, time: 0 });
    run(e, 21);
    expect(e.pump).toBeLessThan(0.05);
  });

  it('a snare sends a comet and lights the clouds', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.simulate({ bands: withHit('snare'), bass: 0, dt: DT, time: 0 });
    expect(e.comets).toHaveLength(1);
    expect(e.flash).toBeGreaterThan(0.8);
  });

  it('a hat makes stars sparkle', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.simulate({ bands: withHit('hats'), bass: 0, dt: DT, time: 0 });
    expect(e.stars.filter((s) => s.tw > 0.8).length).toBeGreaterThan(5);
  });

  it('the sub sets the cruising speed', () => {
    const calm = new SpaceFlightEngine({ random: seeded() });
    const loud = new SpaceFlightEngine({ random: seeded() });
    run(calm, 120);
    run(loud, 120, () => quiet().map((b) => (b.id === 'sub' ? { ...b, level: 0.9 } : b)));
    expect(loud.speed).toBeGreaterThan(calm.speed * 3);
  });

  it('steering is clamped and eases toward the target', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.steerTo(3, -3);
    expect(e.steer).toMatchObject({ tx: 1, ty: -1 });
    run(e, 1);
    expect(e.steer.x).toBeGreaterThan(0);
    expect(e.steer.x).toBeLessThan(0.2);
    run(e, 120);
    expect(e.steer.x).toBeGreaterThan(0.95);
  });

  it('a tap boost warps: big speed, pump and a ring', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    e.boostNow();
    run(e, 1);
    expect(e.speed).toBeGreaterThan(2);
    expect(e.rings.length).toBeGreaterThan(0);
  });

  it('a planet flies in after a couple of seconds, then away, then another comes', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    run(e, 60);
    expect(e.planet).toBeNull();
    run(e, 120);
    expect(e.planet).not.toBeNull();
    run(e, 60 * 60, quiet, 0.5);
    // it passed and another arrived or is due: the cycle keeps going
    expect(e.planet === null || e.planet.z <= 1).toBe(true);
  });

  it('nothing grows without bound over a long run of hits', () => {
    const e = new SpaceFlightEngine({ random: seeded() });
    let i = 0;
    run(e, 3000, () => (i++ % 8 === 0 ? withHit('snare').map((b) => (b.id === 'kick' ? { ...b, onset: true } : b)) : quiet()));
    expect(e.rings.length).toBeLessThanOrEqual(6);
    expect(e.comets.length).toBeLessThanOrEqual(4);
    expect(e.sparks.length).toBeLessThanOrEqual(80);
  });

  it('the art is 160 across and follows the host aspect', () => {
    expect(SpaceFlightEngine.artHeight(400, 560)).toBe(224);
    expect(SpaceFlightEngine.artHeight(393, 852)).toBe(347);
    expect(SpaceFlightEngine.artHeight(1920, 1080)).toBe(90);
    // the player's inline strip on a phone: square pixels, not stretched
    expect(SpaceFlightEngine.artHeight(393, 201)).toBe(82);
    expect(SpaceFlightEngine.artHeight(400, 40)).toBe(48);
    expect(SpaceFlightEngine.artHeight(0, 0)).toBe(220);
    expect(ART_W).toBe(160);
  });

  it('palette colours map to themselves', () => {
    PALETTE_RGB.forEach(([r, g, b], i) => expect(paletteIndex(r, g, b)).toBe(i));
  });
});
