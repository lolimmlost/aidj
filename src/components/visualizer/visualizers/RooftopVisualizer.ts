import type { Visualizer, VisualizerContext } from '../types';
import { RooftopEngine } from './rooftop/engine';

/** Rooftop at dawn (see rooftop/engine.ts): pigeons, AC units, a water tower and a sunrise. */

let engine: RooftopEngine | null = null;

export const RooftopVisualizer: Visualizer = {
  name: 'Rooftop at Dawn',
  id: 'rooftop',

  init() {
    engine ??= new RooftopEngine();
  },

  render(ctx: VisualizerContext) {
    engine ??= new RooftopEngine();
    const bands = ctx.audioData.bands;
    const bass = bands?.find((b) => b.id === 'kick')?.level ?? ctx.audioData.bass;
    engine.lowMotion = !!ctx.lowMotion;
    engine.simulate({ bands, bass, dt: ctx.deltaTime, time: ctx.time });
    if (engine.draw()) engine.paint(ctx.ctx, ctx.width, ctx.height);
  },

  cleanup() {
    engine = null;
  },
};
