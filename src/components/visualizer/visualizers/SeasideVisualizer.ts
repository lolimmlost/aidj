import type { Visualizer, VisualizerContext } from '../types';
import { SeasideEngine } from './seaside/engine';

/** Rooftop by the sea (see seaside/engine.ts): waves on rocks, gulls, a kite, a lighthouse at dusk. */

let engine: SeasideEngine | null = null;

export const SeasideVisualizer: Visualizer = {
  name: 'Rooftop by the Sea',
  id: 'seaside',

  init() {
    engine ??= new SeasideEngine();
  },

  render(ctx: VisualizerContext) {
    engine ??= new SeasideEngine();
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
