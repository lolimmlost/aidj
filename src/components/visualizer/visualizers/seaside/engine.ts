/**
 * Rooftop by the sea: a terrace looking out over the ocean from golden hour into dusk.
 *   kick  → a wave crashes on one of the three rocks near the shore (in turn) and throws spray;
 *           the view pumps a little
 *   sub   → the swell: wave lines rise and roll harder, whitecaps when the sub is big
 *   bass  → the sailboat and buoy bob harder; the buoy light and the lighthouse lamp glow
 *   snare → one gull on the rail flaps; the strongest snares (≤ once per 7 s) send the flock wheeling
 *   hats  → sun glints sparkle on the water, most along the sun's path
 *   vocal → pennant bunting flutters, the kite climbs with the voice; a long loud note loops the kite
 *   world → the sun sinks into the sea over 200 s of play, stars come out, the lighthouse beam
 *           sweeps at dusk, a lantern lights on the deck
 *
 * Drawn in code as pixel art at 160×288, scaled to cover the host with hard edges, keeping the
 * water, rocks and rail in view. `simulate` (state) is apart from `draw`.
 */
import type { BandState } from '../../bands';

export const ART_W = 160;
export const ART_H = 288;
export const FOCUS_Y = 192;
/** Seconds of play from golden hour to dusk. */
export const DUSK_SECONDS = 200;

const P = {
  night: '#1A1530', indigo: '#2B2350', violet: '#45367A', lilac: '#6E4E9E', mauve: '#A2659E', pink: '#E07B8C',
  peach: '#F6A97A', sand: '#FFD8A0', cream: '#FFF3DC', ink: '#22263A', slate: '#3A4058', steel: '#5E6680',
  grey: '#9097AE', pale: '#C9CEDB', red: '#D9505E',
  sea0: '#0C1A2C', sea1: '#14324F', sea2: '#1F5577', sea3: '#2E86A8', sea4: '#5CC2D1', sea5: '#A8EFEA',
};
const SKY_STAGES = [
  [P.lilac, P.mauve, P.pink, P.peach, P.sand, P.cream],
  [P.indigo, P.violet, P.lilac, P.mauve, P.pink, P.peach],
  [P.night, P.night, P.indigo, P.indigo, P.violet, P.lilac],
];
const SEA_STAGES = [
  [P.sea4, P.sea3, P.sea2],
  [P.mauve, P.sea2, P.sea1],
  [P.violet, P.sea1, P.sea0],
];
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

const HORIZON = 150;
const SHORE = 214; // the rail's top; the water ends behind it
const RAIL_Y = 214;
const DECK_Y = 222;
const SUN_X = 72;
const ROCKS = [
  { x: 14, w: 24 },
  { x: 62, w: 20 },
  { x: 104, w: 28 },
];
const GULL_X = [6, 26, 48, 70, 92, 112, 134];
const PENNANTS = 13;
const PENNANT_COLORS = [P.red, P.sand, P.sea4, P.cream, P.pink, P.sea3];
// fixed glint and star spots
const GLINTS: [number, number][] = [];
const STARS: [number, number][] = [];
{
  let s = 4242;
  const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 34; i++) {
    const y = HORIZON + 3 + Math.floor(r() * (SHORE - HORIZON - 16));
    const nearSun = i < 14;
    const x = nearSun ? SUN_X - 8 + Math.floor(r() * 16) : Math.floor(r() * ART_W);
    GLINTS.push([x, y]);
  }
  for (let i = 0; i < 40; i++) STARS.push([Math.floor(r() * ART_W), Math.floor(r() * 100)]);
}

export interface Gull { flapT: number; fly: null | { t: number; dur: number; dir: number; r: number } }
interface Drop { x: number; y: number; vx: number; vy: number; life: number }

export interface SeasideInput {
  bands: BandState[] | undefined;
  /** 0–1, the bass line's level (the kick band's level) */
  bass: number;
  dt: number;
  time: number;
}

/** 0 = golden hour, 1 = sunset, 2 = dusk (by seconds played). */
export function duskStage(played: number): number {
  return Math.min(2, Math.max(0, (played / DUSK_SECONDS) * 2));
}

export class SeasideEngine {
  // state (public for tests)
  played = 0;
  time = 0;
  kickCount = 0;
  rockHit = [9, 9, 9];
  spray: Drop[] = [];
  pump = 0;
  /** Settings → Low motion: the view doesn't pump (characters still react). */
  lowMotion = false;
  sub = 0;
  swell = 0; // wave phase
  bassS = 0;
  gulls: Gull[] = GULL_X.map(() => ({ flapT: 9, fly: null }));
  flockCool = 0;
  glint: number[] = GLINTS.map(() => 9);
  vox = 0;
  voxHigh = 0;
  kiteLoop = 9;
  kiteCool = 0;
  flapPhase = 0;

  private rnd: () => number;
  private art: HTMLCanvasElement | null = null;
  private c: CanvasRenderingContext2D | null = null;
  private bgKey = -1;
  private bg: ImageData | null = null;

  constructor(opts: { random?: () => number } = {}) {
    this.rnd = opts.random ?? Math.random;
  }

  /** The kite's height above the horizon: low at rest, high when the voice is up. */
  kiteHeight(): number {
    return 34 + Math.min(1, this.vox) * 70;
  }

  /** Swell amplitude in art px. */
  swellAmp(): number {
    return 0.6 + Math.min(1, this.sub) * 2.6;
  }

  simulate({ bands, bass, dt, time }: SeasideInput) {
    const b = (id: string) => bands?.find((x) => x.id === id);
    const sub = b('sub');
    const kick = b('kick');
    const snare = b('snare');
    const hats = b('hats');
    const voxB = b('vocal');
    const step = Math.min(Math.max(dt, 0), 0.05);
    this.time = time;
    this.played += step;

    if (kick?.onset) {
      const i = this.kickCount % ROCKS.length;
      this.rockHit[i] = 0;
      const rk = ROCKS[i];
      for (let k = 0; k < 9; k++)
        this.spray.push({ x: rk.x + rk.w * (0.25 + this.rnd() * 0.5), y: SHORE - 12, vx: (this.rnd() - 0.5) * 40, vy: -45 - this.rnd() * 55, life: 0.9 });
      if (this.spray.length > 60) this.spray.splice(0, this.spray.length - 60);
      this.kickCount++;
      this.pump = 1;
    }
    this.pump *= Math.exp(-step / 0.12);
    this.rockHit = this.rockHit.map((t) => t + step);
    for (const d of this.spray) {
      d.life -= step;
      d.vy += 180 * step;
      d.x += d.vx * step;
      d.y += d.vy * step;
    }
    this.spray = this.spray.filter((d) => d.life > 0);

    this.sub += ((sub?.level ?? 0) + (sub?.env ?? 0) * 0.4 - this.sub) * Math.min(1, step * 4);
    this.swell += step * (0.8 + this.sub * 1.6);
    this.bassS += (bass - this.bassS) * Math.min(1, step * 10);

    this.flockCool -= step;
    if (snare?.onset) {
      if ((snare.level ?? 0) > 0.75 && this.flockCool <= 0) {
        this.flockCool = 7;
        this.gulls.forEach((g, i) => (g.fly = { t: -i * 0.05, dur: 3 + this.rnd() * 0.8, dir: i % 2 ? 1 : -1, r: 24 + this.rnd() * 26 }));
      } else {
        const perched = this.gulls.filter((g) => !g.fly);
        if (perched.length) perched[Math.floor(this.rnd() * perched.length)].flapT = 0;
      }
    }
    for (const g of this.gulls) {
      g.flapT += step;
      if (g.fly) {
        g.fly.t += step;
        if (g.fly.t >= g.fly.dur) g.fly = null;
      }
    }
    this.flapPhase += step * 10;

    if (hats?.onset) {
      const n = 3 + Math.floor(this.rnd() * 3);
      for (let k = 0; k < n; k++) {
        // two in three land on the sun's path
        const i = this.rnd() < 0.66 ? Math.floor(this.rnd() * 14) : 14 + Math.floor(this.rnd() * (GLINTS.length - 14));
        this.glint[i] = 0;
      }
    }
    this.glint = this.glint.map((t) => t + step);

    const v = voxB?.level ?? 0;
    this.vox += (v - this.vox) * Math.min(1, step * (v > this.vox ? 5 : 1.2));
    this.voxHigh = this.vox > 0.75 ? this.voxHigh + step : 0;
    this.kiteCool -= step;
    if (this.voxHigh > 0.8 && this.kiteCool <= 0) {
      this.kiteLoop = 0;
      this.kiteCool = 8;
    }
    this.kiteLoop += step;
  }

  // ---------------------------------------------------------------- drawing

  private ensure(): boolean {
    if (this.art) return !!this.c;
    if (typeof document === 'undefined') return false;
    this.art = document.createElement('canvas');
    this.art.width = ART_W;
    this.art.height = ART_H;
    this.c = this.art.getContext('2d');
    return !!this.c;
  }

  private px(x: number, y: number, col: string, w = 1, h = 1) {
    this.c!.fillStyle = col;
    this.c!.fillRect(Math.round(x), Math.round(y), w, h);
  }

  /** Sky + sea gradients for the stage, dithered (cached; the stage changes slowly). */
  private backdrop(stage: number): ImageData {
    const key = Math.round(stage * 32);
    if (this.bg && key === this.bgKey) return this.bg;
    this.bgKey = key;
    const s = key / 32;
    const lo = Math.min(1, Math.floor(s));
    const mix = s - lo;
    const rgb = (h: string) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const sky = SKY_STAGES.map((st) => st.map(rgb));
    const sea = SEA_STAGES.map((st) => st.map(rgb));
    const img = this.c!.createImageData(ART_W, SHORE);
    for (let y = 0; y < SHORE; y++) {
      const isSky = y < HORIZON;
      const t = isSky ? (y / HORIZON) * 5 : ((y - HORIZON) / (SHORE - HORIZON)) * 2;
      const bands = isSky ? 5 : 2;
      const i = Math.min(bands - 1, Math.floor(t));
      const f = t - i;
      for (let x = 0; x < ART_W; x++) {
        const th = BAYER[((y & 3) << 2) | (x & 3)];
        const th2 = BAYER[(((y + 2) & 3) << 2) | ((x + 1) & 3)];
        const st = mix > th2 ? lo + 1 : lo;
        const col = (isSky ? sky : sea)[st][f > th ? i + 1 : i];
        const o = (y * ART_W + x) * 4;
        img.data[o] = col[0];
        img.data[o + 1] = col[1];
        img.data[o + 2] = col[2];
        img.data[o + 3] = 255;
      }
    }
    this.bg = img;
    return img;
  }

  private drawGull(x: number, y: number, pose: 'perch' | 'flap', flip: boolean) {
    // perched: 9×7 white gull with grey back, yellow beak
    const f = (dx: number) => (flip ? x + 8 - dx : x + dx);
    if (pose === 'perch') {
      this.px(f(5), y, P.night, 1, 1);
      this.px(Math.min(f(4), f(7)), y + 1, P.night, 4, 1);
      this.px(Math.min(f(5), f(6)), y + 1, P.cream, 2, 1);
      this.px(f(8), y + 2, P.sand);
      this.px(Math.min(f(1), f(7)), y + 2, P.night, 7, 1);
      this.px(Math.min(f(2), f(7)), y + 3, P.cream, 6, 1);
      this.px(Math.min(f(0), f(2)), y + 3, P.grey, 3, 1);
      this.px(Math.min(f(0), f(3)), y + 4, P.grey, 4, 1);
      this.px(Math.min(f(4), f(6)), y + 4, P.cream, 3, 1);
      this.px(Math.min(f(1), f(6)), y + 5, P.night, 6, 1);
      this.px(f(3), y + 6, P.pink);
      this.px(f(5), y + 6, P.pink);
      return;
    }
    this.drawFlying(x + 4, y + 2, Math.floor(this.flapPhase * 2) % 2 === 0, flip);
  }

  private drawFlying(x: number, y: number, up: boolean, flip: boolean) {
    const s = flip ? -1 : 1;
    this.px(x - 2, y, P.cream, 5, 2);
    this.px(x + s * 3, y, P.sand);
    for (let k = 1; k <= 4; k++) {
      const wy = up ? -Math.min(k, 3) : Math.min(k, 2) - 1;
      this.px(x - 1 - k, y + wy, k > 3 ? P.night : P.grey);
      this.px(x + 1 + k, y + wy, k > 3 ? P.night : P.grey);
    }
  }

  draw(): boolean {
    if (!this.ensure()) return false;
    const c = this.c!;
    const time = this.time;
    const stage = duskStage(this.played);
    const dusk = Math.max(0, Math.min(1, stage - 0.9)); // 0 → 1 as night falls
    c.imageSmoothingEnabled = false;
    c.putImageData(this.backdrop(stage), 0, 0);

    // stars at dusk
    if (dusk > 0.2)
      STARS.forEach(([x, y], i) => {
        if (BAYER[i % 16] < dusk) this.px(x, y, (Math.floor(time * 2) + i) % 7 === 0 ? P.cream : P.grey);
      });

    // the sun sinking into the sea, clipped at the horizon
    const sunY = 92 + (stage / 2) * 72;
    for (let dy = -10; dy <= 10; dy++)
      for (let dx = -10; dx <= 10; dx++) {
        const y = sunY + dy;
        if (y >= HORIZON) continue;
        const d = Math.hypot(dx, dy);
        if (d < 7) this.px(SUN_X + dx, y, stage > 1.2 ? P.peach : P.cream);
        else if (d < 9) this.px(SUN_X + dx, y, stage > 1.2 ? P.pink : P.sand);
        else if (d < 10.5 && BAYER[(((dy + 16) & 3) << 2) | ((dx + 16) & 3)] < 0.5) this.px(SUN_X + dx, y, P.peach);
      }
    // clouds
    [[10, 40, 46], [96, 70, 40], [30, 112, 34]].forEach(([x0, y0, w], k) => {
      const x = ((x0 + time * (1.2 + k * 0.5)) % (ART_W + 60)) - 50;
      const col = stage < 0.8 ? P.cream : stage < 1.5 ? P.pink : P.violet;
      this.px(x, y0, col, w, 2);
      this.px(x + 5, y0 - 1, col, w - 14, 1);
    });

    // headland + lighthouse (bass lamp; the beam sweeps at dusk)
    for (let y = 138; y < HORIZON + 6; y++) {
      const x0 = 118 + Math.max(0, 144 - y) * 2;
      this.px(x0, y, P.ink, ART_W - x0, 1);
    }
    this.px(134, 106, P.night, 10, 34);
    this.px(135, 107, P.cream, 8, 32);
    for (const by of [114, 124, 134]) this.px(135, by, P.red, 8, 3);
    this.px(133, 100, P.night, 12, 7);
    const lamp = 0.25 + this.bassS * 0.75 + dusk * 0.4;
    this.px(135, 101, lamp > 0.7 ? P.cream : lamp > 0.45 ? P.sand : P.peach, 8, 5);
    this.px(136, 97, P.night, 6, 3);
    if (lamp > 0.7)
      for (const [gx, gy] of [[-2, 2], [10, 2], [4, -2]]) this.px(135 + gx, 101 + gy, P.sand, 2, 2);
    if (dusk > 0.05) {
      const ang = time * 0.9;
      const len = 70;
      for (let r = 6; r < len; r++) {
        const spread = r * 0.18;
        const cx = 139 + Math.cos(ang) * r;
        const cy = 103 + Math.sin(ang) * r * 0.25;
        for (let s = -spread; s <= spread; s += 1)
          if (BAYER[((Math.round(cy + s) & 3) << 2) | (Math.round(cx) & 3)] < dusk * 0.45 * (1 - r / len)) this.px(cx, cy + s, P.sand);
      }
    }

    // swell lines, whitecaps, sun path, glints
    const amp = this.swellAmp();
    for (let k = 0; k < 9; k++) {
      const depth = k / 8; // 0 at the horizon … 1 near the shore
      const y0 = HORIZON + 3 + Math.round(depth * depth * (SHORE - HORIZON - 14));
      const spacing = 10 + depth * 18;
      const len = 3 + depth * 8;
      const yOff = Math.sin(this.swell * 2 + k) * amp * (0.3 + depth);
      const drift = (this.swell * (6 + depth * 14) + k * 13) % spacing;
      for (let x = -spacing + drift; x < ART_W; x += spacing) {
        this.px(x, y0 + yOff, depth > 0.5 ? P.sea4 : P.sea3, Math.round(len), 1);
        if (this.sub > 0.65 && depth > 0.3 && (Math.round(x) + k) % 3 === 0) this.px(x + 1, y0 + yOff - 1, P.cream, Math.max(1, Math.round(len / 2)), 1);
      }
    }
    const sunVisible = Math.max(0, 1 - Math.max(0, stage - 1.3) * 1.6);
    if (sunVisible > 0)
      for (let y = HORIZON + 1; y < SHORE - 12; y += 2) {
        const w = Math.max(1, Math.round((5 - (y - HORIZON) * 0.04) * sunVisible + Math.sin(time * 3 + y) * 1.5));
        if (BAYER[(y & 3) << 2] < sunVisible) this.px(SUN_X - w / 2 + Math.sin(time * 2 + y * 0.7) * 2, y, stage > 1.2 ? P.pink : P.sand, w, 1);
      }
    GLINTS.forEach(([x, y], i) => {
      const t = this.glint[i];
      if (t < 0.06) {
        this.px(x - 1, y, P.cream, 3, 1);
        this.px(x, y - 1, P.cream, 1, 3);
      } else if (t < 0.16) this.px(x, y, P.sand);
    });

    // sailboat + buoy (bass)
    const bob = (ph: number) => Math.sin(time * 2.2 + ph) * (0.5 + this.bassS * 2.2);
    const bx = ((20 + time * 1.5) % (ART_W + 40)) - 20;
    const by = 160 + bob(0);
    this.px(bx, by + 6, P.night, 12, 1);
    this.px(bx + 1, by + 7, P.night, 10, 1);
    this.px(bx + 2, by + 6, P.cream, 8, 1);
    this.px(bx + 5, by - 6, P.night, 1, 12);
    for (let r = 0; r < 10; r++) this.px(bx + 6, by - 5 + r, P.cream, Math.max(1, Math.round(r * 0.55)), 1);
    for (let r = 0; r < 6; r++) this.px(bx + 4 - Math.round(r * 0.5), by + r - 1, P.pale, Math.max(1, Math.round(r * 0.5)), 1);
    const buoyY = 182 + bob(1.7);
    this.px(94, buoyY, P.night, 5, 6);
    this.px(95, buoyY + 1, P.red, 3, 4);
    this.px(96, buoyY - 2, P.night, 1, 2);
    if (this.bassS > 0.45 || Math.floor(time * 1.5) % 2 === 0) this.px(95, buoyY - 4, this.bassS > 0.6 ? P.cream : P.pink, 3, 2);

    // rocks + crashing waves (kick)
    ROCKS.forEach((rk, i) => {
      const top = SHORE - 12;
      for (let r = 0; r < 12; r++) {
        const inset = Math.max(0, 4 - r) * 2;
        this.px(rk.x + inset, top + r, r < 2 ? P.steel : P.slate, rk.w - inset * 2, 1);
      }
      this.px(rk.x + 6, top + 1, P.grey, 4, 1);
      const t = this.rockHit[i];
      // foam that breaks over the rock on the kick, then settles as a white collar
      const foam = t < 0.3 ? 1 - t / 0.3 : 0;
      // a broken collar of foam at the waterline, always; a dithered burst over the rock on the kick
      for (let x = rk.x - 3; x < rk.x + rk.w + 3; x++)
        if (BAYER[((top + 10) & 3) * 4 + ((x + Math.floor(time * 4)) & 3)] < 0.6) this.px(x, top + 10, P.pale);
      if (foam > 0) {
        const h = Math.round(4 + foam * 7);
        for (let r = 0; r < h; r++) {
          const y = top + 9 - r;
          const half = Math.round((rk.w / 2 + 3) * (1 - r / (h + 2)));
          const cx = rk.x + rk.w / 2;
          for (let x = Math.round(cx - half); x < cx + half; x++)
            if (BAYER[((y & 3) << 2) | (x & 3)] < foam * (1 - r / (h + 1)) + 0.15) this.px(x, y, r < 2 ? P.pale : P.cream);
        }
      }
    });
    for (const d of this.spray) this.px(d.x, d.y, d.life > 0.45 ? P.cream : P.pale, d.life > 0.6 ? 2 : 1, d.life > 0.6 ? 2 : 1);

    // kite (vocal) tethered to the right post
    const anchor = [152, RAIL_Y - 6];
    const kh = this.kiteHeight();
    let kx = 116 + Math.sin(time * 0.7) * 8;
    let ky = HORIZON - kh + Math.sin(time * 1.3) * 3;
    if (this.kiteLoop < 1.2) {
      const a = (this.kiteLoop / 1.2) * Math.PI * 2;
      kx += Math.sin(a) * 12;
      ky += (1 - Math.cos(a)) * -10;
    }
    const steps = 40;
    for (let i = 0; i <= steps; i += 2) {
      const t = i / steps;
      const sag = Math.sin(t * Math.PI) * 6;
      this.px(anchor[0] + (kx - anchor[0]) * t, anchor[1] + (ky + 8 - anchor[1]) * t + sag, P.pale);
    }
    for (let r = 0; r < 9; r++) {
      const w = r < 4 ? r * 2 + 1 : (8 - r) * 2 + 1;
      this.px(kx - Math.floor(w / 2), ky + r, P.night, w, 1);
      if (w > 2) this.px(kx - Math.floor(w / 2) + 1, ky + r, r < 4 ? P.red : P.sand, w - 2, 1);
    }
    for (let k = 1; k <= 3; k++) this.px(kx + Math.sin(time * 6 + k) * 2, ky + 9 + k * 3, k % 2 ? P.red : P.sea4, 2, 1);

    // bunting (vocal) across the front, over the water
    const sagY = (x: number) => 186 + Math.round(Math.sin((x / ART_W) * Math.PI) * 6);
    for (const px of [2, 156]) this.px(px, 182, P.night, 2, RAIL_Y - 182);
    for (let x = 3; x < 156; x++) this.px(x, sagY(x), P.slate);
    const flutter = 0.3 + this.vox * 2.5;
    for (let i = 0; i < PENNANTS; i++) {
      const x = 8 + i * 11.5;
      const y = sagY(x) + 1;
      const tip = Math.round(Math.sin(time * (4 + this.vox * 10) + i * 0.9) * flutter);
      const col = PENNANT_COLORS[i % PENNANT_COLORS.length];
      for (let r = 0; r < 6; r++) {
        const w = Math.max(1, 5 - r);
        this.px(x + (r > 2 ? Math.round((tip * (r - 2)) / 3) : 0) + Math.floor((5 - w) / 2), y + r, col, w, 1);
      }
    }

    // rail + gulls (snare); the band under the rail is repainted every frame
    this.px(0, RAIL_Y, P.ink, ART_W, DECK_Y - RAIL_Y);
    this.px(0, RAIL_Y, P.pale, ART_W, 1);
    this.px(0, RAIL_Y + 1, P.grey, ART_W, 2);
    for (let x = 4; x < ART_W; x += 10) this.px(x, RAIL_Y + 3, P.steel, 2, DECK_Y - RAIL_Y - 3);
    this.gulls.forEach((g, i) => {
      const x = GULL_X[i] + 4;
      const y = RAIL_Y - 7;
      const flip = i % 2 === 1;
      if (g.fly && g.fly.t > 0) {
        const k = g.fly.t / g.fly.dur;
        const ang = k * Math.PI * 2 * g.fly.dir;
        const lift = Math.sin(k * Math.PI);
        const fx = x + 4 + Math.sin(ang) * g.fly.r * lift;
        const fy = y + 2 - lift * (54 + g.fly.r * 0.6) + (1 - Math.cos(ang)) * 5 * lift;
        this.drawFlying(fx, fy, Math.floor(this.flapPhase + i) % 2 === 0, Math.cos(ang) * g.fly.dir < 0);
        return;
      }
      if (g.flapT < 0.3) {
        const hop = Math.sin((g.flapT / 0.3) * Math.PI) * 3;
        this.drawGull(x, y - hop, 'flap', flip);
        return;
      }
      this.drawGull(x, y, 'perch', flip);
    });

    // deck + lantern (lights at dusk)
    for (let y = DECK_Y; y < ART_H; y++) this.px(0, y, (y - DECK_Y) % 7 === 0 ? P.ink : P.slate, ART_W, 1);
    for (let x = 10; x < ART_W; x += 37) this.px(x, DECK_Y, P.ink, 1, ART_H - DECK_Y);
    this.px(24, 236, P.night, 7, 11);
    this.px(25, 237, dusk > 0.3 ? P.sand : P.steel, 5, 8);
    this.px(26, 233, P.night, 3, 3);
    if (dusk > 0.3)
      for (let dy = -9; dy <= 9; dy++)
        for (let dx = -9; dx <= 9; dx++) {
          const d = Math.hypot(dx, dy);
          if (d > 5 && d < 9 && BAYER[(((241 + dy) & 3) << 2) | ((27 + dx) & 3)] < dusk * 0.35) this.px(27 + dx, 241 + dy, P.peach);
        }
    return true;
  }

  static cover(w: number, h: number) {
    const s = Math.max(w / ART_W, h / ART_H);
    const dw = ART_W * s;
    const dh = ART_H * s;
    const dy = Math.min(0, Math.max(h - dh, h / 2 - FOCUS_Y * s));
    return { s, dx: (w - dw) / 2, dy, dw, dh };
  }

  paint(ctx: CanvasRenderingContext2D, width: number, height: number) {
    if (!this.art) return;
    const { s, dx, dy, dw, dh } = SeasideEngine.cover(width, height);
    const z = 1 + (this.lowMotion ? 0 : this.pump * 0.022);
    const fx = width / 2;
    const fy = dy + FOCUS_Y * s;
    ctx.save();
    ctx.fillStyle = P.night;
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = false;
    ctx.translate(fx, fy);
    ctx.scale(z, z);
    ctx.translate(-fx, -fy);
    ctx.drawImage(this.art, dx, dy, dw, dh);
    ctx.restore();
  }
}
