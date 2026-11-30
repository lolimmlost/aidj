import type { Visualizer, VisualizerContext } from '../types';
import { LaundromatEngine } from './laundromat/engine';

/** Laundromat, 3 AM (see laundromat/engine.ts): every part of the mix has its own cast. */

let engine: LaundromatEngine | null = null;

export const LaundromatVisualizer: Visualizer = {
  name: 'Laundromat',
  id: 'laundromat',

  init() {
    engine ??= new LaundromatEngine();
  },

  render(ctx: VisualizerContext) {
    engine ??= new LaundromatEngine();
    const bands = ctx.audioData.bands;
    // the bass line: the kick band's level (60–130 Hz) carries it between kicks
    const bass = bands?.find((b) => b.id === 'kick')?.level ?? ctx.audioData.bass;
    engine.lowMotion = !!ctx.lowMotion;
    engine.simulate({ bands, bass, dt: ctx.deltaTime, time: ctx.time });
    if (engine.draw()) engine.paint(ctx.ctx, ctx.width, ctx.height);
    else {
      ctx.ctx.fillStyle = '#0B0E14';
      ctx.ctx.fillRect(0, 0, ctx.width, ctx.height);
    }
  },

  cleanup() {
    engine = null;
  },
};
