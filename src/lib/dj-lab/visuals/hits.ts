import type { BandState } from '@/components/visualizer/bands';

/** One drawn frame: what is heard, and how long ago each sound hit. */
export interface Moment {
  /** seconds since the scene opened, and since the frame before */
  t: number;
  dt: number;
  /** 0–1: how loud, how long without a kick, a bass held in a break, a voice */
  energy: number;
  calm: number;
  held: number;
  voice: number;
  /** seconds since the last kick */
  kick: number;
  kicked: boolean;
  snared: boolean;
  hatted: boolean;
  plucked: boolean;
  /** the kick is back after a break */
  dropped: boolean;
  /** where a finger holds the picture, in its points */
  finger?: { x: number; y: number };
}

const ease = (dt: number, over: number) => 1 - Math.exp(-dt / over);

/** Turns the bands into moments, as the iPhone app's scenes hear them. */
export class Hits {
  private t = 0;
  private energy = 0;
  private calm = 0;
  private held = 0;
  private kick = 9;

  next(bands: BandState[], dt: number, finger?: { x: number; y: number }): Moment {
    dt = Math.min(0.1, Math.max(0, dt));
    this.t += dt;
    const of = (id: BandState['id']) => bands.find((b) => b.id === id);
    const kicked = !!of('kick')?.onset;
    const loud = bands.length ? bands.reduce((sum, b) => sum + b.level, 0) / bands.length : 0;
    this.energy += (loud - this.energy) * ease(dt, 0.8);
    const dropped = kicked && this.calm > 0.6 && this.t > 6;
    this.kick = kicked ? dt : this.kick + dt;
    const calm = Math.min(1, Math.max(0, (this.kick - 1.6) / 1.6));
    this.calm += (calm - this.calm) * ease(dt, calm < this.calm ? 0.08 : 0.6);
    const held = (of('sub')?.level ?? 0) ** 1.5 * this.calm;
    this.held += (held - this.held) * ease(dt, held > this.held ? 0.03 : 0.08);
    return {
      t: this.t,
      dt,
      energy: this.energy,
      calm: this.calm,
      held: this.held,
      voice: of('vocal')?.level ?? 0,
      kick: this.kick,
      kicked,
      snared: !!of('snare')?.onset,
      hatted: !!of('hats')?.onset,
      plucked: !!of('sub')?.onset,
      dropped,
      finger,
    };
  }
}
