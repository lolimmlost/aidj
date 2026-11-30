import type { Visualizer, VisualizerContext } from '../types';
import { SpaceFlightEngine } from './space-flight/engine';

/**
 * Space flight (see space-flight/engine.ts): fly forward through a pixel-art sky driven by the
 * five bands. Drag on the visualizer to steer, tap for a warp boost. Taps on the host's own
 * controls (buttons, sliders, links) are left alone.
 */

let engine: SpaceFlightEngine | null = null;
let host: HTMLElement | null = null;
let detach: (() => void) | null = null;

const INTERACTIVE = 'button, a, input, select, textarea, label, [role="slider"], [role="dialog"], [role="button"]';

function attach(canvas: HTMLCanvasElement) {
  const el = canvas.parentElement;
  if (!el || el === host) return;
  detach?.();
  host = el;
  let down: { t: number; x: number; y: number; id: number } | null = null;
  const toSteer = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    engine?.steerTo(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
  };
  const ignored = (e: PointerEvent) => !!(e.target as Element | null)?.closest?.(INTERACTIVE);
  const onDown = (e: PointerEvent) => {
    if (ignored(e)) return;
    down = { t: performance.now(), x: e.clientX, y: e.clientY, id: e.pointerId };
    toSteer(e);
  };
  const onMove = (e: PointerEvent) => {
    if (down?.id === e.pointerId || (e.pointerType === 'mouse' && !ignored(e))) toSteer(e);
  };
  const onUp = (e: PointerEvent) => {
    if (!down || down.id !== e.pointerId) return;
    const quick = performance.now() - down.t < 250 && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 12;
    if (quick) engine?.boostNow();
    down = null;
    if (e.pointerType !== 'mouse') engine?.steerTo(0, 0);
  };
  const onLeave = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && !down) engine?.steerTo(0, 0);
  };
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('pointerleave', onLeave);
  detach = () => {
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    el.removeEventListener('pointerleave', onLeave);
    host = null;
  };
}

export const SpaceFlightVisualizer: Visualizer = {
  name: 'Space Flight',
  id: 'space-flight',

  init(ctx: VisualizerContext) {
    engine ??= new SpaceFlightEngine({ low: ctx.quality === 'low' });
    attach(ctx.canvas);
  },

  render(ctx: VisualizerContext) {
    engine ??= new SpaceFlightEngine({ low: ctx.quality === 'low' });
    attach(ctx.canvas);
    engine.setLowQuality(ctx.quality === 'low');
    const bands = ctx.audioData.bands;
    // the bass line: the kick band's level (60–130 Hz) carries it between kicks
    const bass = bands?.find((b) => b.id === 'kick')?.level ?? ctx.audioData.bass;
    engine.lowMotion = !!ctx.lowMotion;
    engine.simulate({ bands, bass, dt: ctx.deltaTime, time: ctx.time });
    if (engine.draw(ctx.width, ctx.height)) engine.paint(ctx.ctx, ctx.width, ctx.height);
  },

  cleanup() {
    detach?.();
    detach = null;
    engine = null;
  },
};
