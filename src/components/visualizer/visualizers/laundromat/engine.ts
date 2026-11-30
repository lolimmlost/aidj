/**
 * Laundromat, 3 AM: a pixel-art scene where each part of the mix has its own cast.
 *   kick  → washers jolt in a cascade, one per kick, left to right (+ a small pump of the room)
 *   sub   → water level in every drum; a big sub surge fills them and spills foam from the doors
 *   bass  → the dryers in the bay below tumble faster, and their doors rattle when it's heavy
 *   snare → the change machine spits a coin that bounces across the floor
 *   hats  → 1–2 of the 4 ceiling tubes flicker (the room dips darker for a moment)
 *   vocal → the cat on the table: sleeps, twitches an ear, sways its tail, sits up, sings on long notes
 *   world → a car's headlights sweep the back wall every so often
 *
 * Sprites (public/visualizer/laundromat, 1 px = 1 art pixel, strips with 1-px gutters) are drawn at
 * 160×288 into an offscreen canvas, then scaled to cover the host with hard edges, keeping the
 * washers and dryers in view when the host is short. `simulate` (state) is apart from `draw`
 * (pixels) so the state can be tested without a canvas.
 */
import type { BandState } from '../../bands';

export const ART_W = 160;
export const ART_H = 288;
/** Kept in view when the host is shorter than the scene (washers + dryer bay). */
export const FOCUS_Y = 145;
const WASH_X = [6, 36, 66, 96, 126];
const WASH_TOP = 106; // sprite row 0 (the body starts at row 2 → y 108; feet end at 137)
const DRY_WINDOW_Y = 153;
const TABLE_TOP = 209;
const MACHINE = { x: 3, y: 181 };
const TUBES: [number, number][] = [
  [10, 12],
  [49, 16],
  [81, 16],
  [120, 12],
];
/** Rows the washer body moves in each of its 9 frames (idle ×4, wind-up, hit ×2, settle ×2). */
export const WASH_DY = [0, 0, 0, 0, 1, -2, -1, 1, 0];

interface Strip { file: string; w: number; h: number; n: number; img?: HTMLImageElement }
export interface Coin { x: number; y: number; vx: number; vy: number; life: number; spin: number }

export interface LaundryInput {
  bands: BandState[] | undefined;
  /** 0–1, the bass line's level (the kick band's level), for the dryers */
  bass: number;
  dt: number;
  time: number;
}

/** Washer frame for a washer hit `t` seconds ago (idle spins when the hit is over). */
export function washerFrame(t: number, time: number, i: number): number {
  if (t < 0.04) return 4;
  if (t < 0.1) return 5;
  if (t < 0.16) return 6;
  if (t < 0.22) return 7;
  if (t < 0.3) return 8;
  return Math.floor(time * 8 + i * 1.7) % 4;
}

/** Cat frame from the vocal state (12 frames: sleep 0–1, ear 2–3, tail 4–7, sit 8–9, sing 10–11). */
export function catFrame(s: { sit: number; vox: number; voxHigh: number; earT: number }, time: number): number {
  if (s.sit > 0.5) return s.voxHigh > 0.5 ? 10 + (Math.floor(time * 3) % 2) : s.sit < 0.85 ? 8 : 9;
  if (s.sit > 0.15) return 8;
  if (s.vox > 0.28) return 4 + (Math.floor(time * 5) % 4);
  if (s.earT < 0.35) return s.earT < 0.17 ? 2 : 3;
  return Math.floor(time * 1.2) % 2;
}

export interface LaundromatOptions {
  spriteBase?: string;
  random?: () => number;
}

export class LaundromatEngine {
  // state (public for tests)
  kickCount = 0;
  washHit = [9, 9, 9, 9, 9];
  sub = 0;
  bassS = 0;
  dryPhase = 0;
  foamT = 9;
  foamCool = 0;
  machineT = 9;
  coins: Coin[] = [];
  tubeT = [9, 9, 9, 9];
  vox = 0;
  voxHigh = 0;
  earT = 9;
  catSit = 0;
  lightT = 9;
  lightNext = 6;
  pump = 0;
  /** Settings → Low motion: the view doesn't pump (characters still react). */
  lowMotion = false;
  time = 0;

  private rnd: () => number;
  private base: string;
  private art: HTMLCanvasElement | null = null;
  private c: CanvasRenderingContext2D | null = null;
  private bg: HTMLImageElement | null = null;
  private strips: Record<string, Strip> = {
    w0: { file: 'washer_red', w: 28, h: 32, n: 9 },
    w1: { file: 'washer_grey', w: 28, h: 32, n: 9 },
    w2: { file: 'washer_tan', w: 28, h: 32, n: 9 },
    w3: { file: 'washer_green', w: 28, h: 32, n: 9 },
    water: { file: 'drum_water', w: 18, h: 18, n: 6 },
    foam: { file: 'foam_spill', w: 24, h: 10, n: 4 },
    dryer: { file: 'dryer', w: 20, h: 20, n: 8 },
    machine: { file: 'change_machine', w: 18, h: 34, n: 2 },
    coin: { file: 'coin', w: 4, h: 4, n: 4 },
    tube: { file: 'tube', w: 30, h: 3, n: 3 },
    flicker: { file: 'tube_flicker', w: 38, h: 11, n: 1 },
    cat: { file: 'cat', w: 24, h: 16, n: 12 },
    light: { file: 'headlight', w: 160, h: 60, n: 6 },
  };

  constructor(opts: LaundromatOptions = {}) {
    this.rnd = opts.random ?? Math.random;
    this.base = opts.spriteBase ?? '/visualizer/laundromat/';
  }

  /** Advance the state one frame (no drawing). */
  simulate({ bands, bass, dt, time }: LaundryInput) {
    const b = (id: string) => bands?.find((x) => x.id === id);
    const sub = b('sub');
    const kick = b('kick');
    const snare = b('snare');
    const hats = b('hats');
    const voxB = b('vocal');
    const step = Math.min(Math.max(dt, 0), 0.05);
    this.time = time;

    if (kick?.onset) {
      this.washHit[this.kickCount % 5] = 0;
      this.kickCount++;
      this.pump = 1;
    }
    this.pump *= Math.exp(-step / 0.12);
    for (let i = 0; i < 5; i++) this.washHit[i] += step;

    this.sub += ((sub?.level ?? 0) + (sub?.env ?? 0) * 0.4 - this.sub) * Math.min(1, step * 5);
    this.foamCool -= step;
    if (sub?.onset && this.sub > 0.7 && this.foamCool <= 0) {
      this.foamT = 0;
      this.foamCool = 6;
    }
    this.foamT += step;

    this.bassS += (bass - this.bassS) * Math.min(1, step * 10);
    this.dryPhase += step * (2 + this.bassS * 22);

    if (snare?.onset) {
      this.machineT = 0;
      this.coins.push({ x: MACHINE.x + 9, y: MACHINE.y + 26, vx: 22 + this.rnd() * 30, vy: -55 - this.rnd() * 30, life: 2.6, spin: 0 });
      if (this.coins.length > 8) this.coins.shift();
    }
    this.machineT += step;
    const floor = MACHINE.y + 36;
    for (const cn of this.coins) {
      cn.life -= step;
      cn.vy += 320 * step;
      cn.x += cn.vx * step;
      cn.y += cn.vy * step;
      cn.spin += step * 12;
      if (cn.y > floor) {
        cn.y = floor;
        cn.vy *= -0.45;
        cn.vx *= 0.7;
      }
    }
    this.coins = this.coins.filter((cn) => cn.life > 0);

    if (hats?.onset) {
      const n = this.rnd() < 0.35 ? 2 : 1;
      for (let k = 0; k < n; k++) this.tubeT[Math.floor(this.rnd() * 4)] = 0;
    }
    for (let i = 0; i < 4; i++) this.tubeT[i] += step;

    const v = voxB?.level ?? 0;
    this.vox += (v - this.vox) * Math.min(1, step * (v > this.vox ? 6 : 1.2));
    if (voxB?.onset && this.vox < 0.3) this.earT = 0;
    this.earT += step;
    this.voxHigh = this.vox > 0.72 ? this.voxHigh + step : 0;
    this.catSit += ((this.vox > 0.5 ? 1 : 0) - this.catSit) * Math.min(1, step * 4);

    this.lightNext -= step;
    if (this.lightNext <= 0) {
      this.lightT = 0;
      this.lightNext = 10 + this.rnd() * 10;
    }
    this.lightT += step;
  }

  /** Water frame (0–5): two-thirds full at most, brim-full only during the foam surge. */
  waterLevel(i: number): number {
    const surge = this.foamT < 1.2;
    const level = Math.min(surge ? 5 : 3, Math.round(Math.min(1, this.sub) * 3.4) + (surge ? 2 : 0));
    return Math.min(surge ? 5 : 4, level + (this.washHit[i] < 0.3 ? 1 : 0));
  }

  private ensure(): boolean {
    if (this.art) return !!this.c;
    if (typeof document === 'undefined') return false;
    this.art = document.createElement('canvas');
    this.art.width = ART_W;
    this.art.height = ART_H;
    this.c = this.art.getContext('2d');
    this.bg = new Image();
    this.bg.src = `${this.base}background.png`;
    for (const s of Object.values(this.strips)) {
      s.img = new Image();
      s.img.src = `${this.base}${s.file}.png`;
    }
    return !!this.c;
  }

  private ready(): boolean {
    const ok = (im?: HTMLImageElement | null) => !!im && im.complete && im.naturalWidth > 0;
    return ok(this.bg) && Object.values(this.strips).every((s) => ok(s.img));
  }

  private frame(key: string, i: number, x: number, y: number) {
    const s = this.strips[key];
    const f = Math.max(0, Math.min(s.n - 1, Math.floor(i)));
    this.c!.drawImage(s.img!, f * (s.w + 1), 0, s.w, s.h, Math.round(x), Math.round(y), s.w, s.h);
  }

  /** Draw the current state into the art canvas. False until the sprites have loaded (or with no DOM). */
  draw(): boolean {
    if (!this.ensure() || !this.ready()) return false;
    const c = this.c!;
    const time = this.time;
    c.imageSmoothingEnabled = false;
    c.globalAlpha = 1;
    c.drawImage(this.bg!, 0, 0);
    if (this.lightT < 1.4) this.frame('light', (this.lightT / 1.4) * 6, 0, 30);

    // washers (kick cascade) + water (sub) + foam (sub surge)
    for (let i = 0; i < 5; i++) {
      const f = washerFrame(this.washHit[i], time, i);
      const x = WASH_X[i] - 1;
      const dy = WASH_DY[f];
      this.frame(`w${i % 4}`, f, x, WASH_TOP);
      const lv = this.waterLevel(i);
      if (lv > 0) this.frame('water', lv, x + 4, WASH_TOP + 9 + dy);
      if (this.foamT < 1.2) this.frame('foam', Math.min(3, (this.foamT / 0.6) * 4), x + 2, WASH_TOP + 24 + dy);
    }

    // dryers in the bay (bass): tumble speed, doors rattle when it's heavy
    const rattle = this.bassS > 0.62 ? (Math.floor(this.dryPhase * 2) % 2 ? 1 : 0) : 0;
    for (let i = 0; i < 5; i++) this.frame('dryer', (this.dryPhase + i * 2.3) % 8, WASH_X[i] + 4 + (i % 2 ? -rattle : rattle), DRY_WINDOW_Y);

    // change machine (snare) + coins
    this.frame('machine', this.machineT < 0.14 ? 1 : 0, MACHINE.x, MACHINE.y);
    for (const cn of this.coins) {
      c.globalAlpha = Math.min(1, cn.life * 2);
      this.frame('coin', cn.spin % 4, cn.x - 2, cn.y - 4);
    }
    c.globalAlpha = 1;

    // cat on the table (vocal)
    this.frame('cat', catFrame({ sit: this.catSit, vox: this.vox, voxHigh: this.voxHigh, earT: this.earT }, time), 108, TABLE_TOP - 16);

    // tubes (hats): bright flash, off, dim, back on
    let dark = 0;
    TUBES.forEach(([x, y], i) => {
      // low motion: the tubes stay lit (no flicker / dark flash)
      const t = this.lowMotion ? 1 : this.tubeT[i];
      if (t < 0.05) this.frame('flicker', 0, x - 4, y - 4);
      else if (t < 0.1) {
        this.frame('tube', 2, x, y);
        dark += 0.05;
      } else this.frame('tube', t < 0.17 ? 1 : 0, x, y);
    });
    if (dark > 0) {
      c.globalAlpha = dark;
      c.fillStyle = '#0B0E14';
      c.fillRect(0, 0, ART_W, ART_H);
      c.globalAlpha = 1;
    }
    return true;
  }

  /** Where the art lands on a w×h host: cover, keeping FOCUS_Y in view. */
  static cover(w: number, h: number) {
    const s = Math.max(w / ART_W, h / ART_H);
    const dw = ART_W * s;
    const dh = ART_H * s;
    const dy = Math.min(0, Math.max(h - dh, h / 2 - FOCUS_Y * s));
    return { s, dx: (w - dw) / 2, dy, dw, dh };
  }

  /** Scale the art onto the host canvas (cover) with the kick pump around the washers. */
  paint(ctx: CanvasRenderingContext2D, width: number, height: number) {
    if (!this.art) return;
    const { s, dx, dy, dw, dh } = LaundromatEngine.cover(width, height);
    const z = 1 + (this.lowMotion ? 0 : this.pump * 0.025);
    const fx = width / 2;
    const fy = dy + FOCUS_Y * s;
    ctx.save();
    ctx.fillStyle = '#0B0E14';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = false;
    ctx.translate(fx, fy);
    ctx.scale(z, z);
    ctx.translate(-fx, -fy);
    ctx.drawImage(this.art, dx, dy, dw, dh);
    ctx.restore();
  }
}
