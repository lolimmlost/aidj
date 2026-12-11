/**
 * Space flight: you fly forward through a pixel-art sky and the mix drives the flight.
 *   sub   → cruising speed + nebula density (clouds you fly through)
 *   kick  → pump (the frame punches in), speed burst, shockwave ring from the vanishing point
 *   bass  → a ringed planet flies past, throbbing with the bass line
 *   snare → a comet whooshes past and the clouds flash like lightning
 *   hats  → stars sparkle
 *   vocal → an aurora ribbon waves across the sky
 * Drag to steer (the view banks), tap for a warp boost.
 *
 * Drawn at 160 art pixels across into an offscreen canvas, snapped to a 25-colour palette with
 * ordered dithering, then scaled onto the host canvas with hard edges. `simulate` (state) is kept
 * apart from `draw` (pixels) so the state can be tested without a canvas.
 */
import type { BandState } from '../../bands';

export const ART_W = 160;

const PALETTE = [
  '#04040E', '#090A1C', '#10132E', '#181D42', '#222A58', '#2E3A70', '#3F4F8C', '#5A6FAE', '#8399D0', '#B8C8EE', '#EEF3FF',
  '#1A1033', '#2C1850', '#44226E', '#62308C', '#8A46A8',
  '#0B2A33', '#12424C', '#1C6470', '#2C8E96', '#5CC4C4', '#A6ECE4',
  '#F2A65A', '#FFD98A', '#FFF6D6',
];
const PAL_RGB = PALETTE.map((h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]);
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v / 16 - 0.5) * 26);

let LUT: Uint8Array | null = null;
/** Nearest palette entry for each 5-bit RGB colour (built once). */
export function paletteIndex(r: number, g: number, b: number): number {
  if (!LUT) {
    LUT = new Uint8Array(32 * 32 * 32);
    for (let R = 0; R < 32; R++)
      for (let G = 0; G < 32; G++)
        for (let B = 0; B < 32; B++) {
          const r8 = R * 8 + 4, g8 = G * 8 + 4, b8 = B * 8 + 4;
          let best = 0;
          let bd = Infinity;
          for (let i = 0; i < PAL_RGB.length; i++) {
            const [pr, pg, pb] = PAL_RGB[i];
            const d = (r8 - pr) ** 2 * 0.3 + (g8 - pg) ** 2 * 0.59 + (b8 - pb) ** 2 * 0.11;
            if (d < bd) {
              bd = d;
              best = i;
            }
          }
          LUT[(R << 10) | (G << 5) | B] = best;
        }
  }
  return LUT[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
}
export const PALETTE_RGB = PAL_RGB;

// ---- value noise ----
const PERM = new Uint8Array(512);
{
  let s = 1337;
  const p = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    s = (s * 16807) % 2147483647;
    const j = s % (i + 1);
    [p[i], p[j]] = [p[j], p[i]];
  }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
}
const vn = (x: number, y: number) => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const X = xi & 255;
  const Y = yi & 255;
  const a = PERM[PERM[X] + Y];
  const b = PERM[PERM[X + 1] + Y];
  const c = PERM[PERM[X] + Y + 1];
  const d = PERM[PERM[X + 1] + Y + 1];
  return ((a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v) / 255;
};
const fbm = (x: number, y: number) => vn(x, y) * 0.62 + vn(x * 2.03 + 5.2, y * 2.03 + 1.3) * 0.38;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export interface FlightInput {
  bands: BandState[] | undefined;
  /** 0–1, the bass line's level (the kick band's level), for the planet */
  bass: number;
  dt: number;
  time: number;
}

interface Star { x: number; y: number; z: number; tw: number }
interface Ring { r: number; life: number }
interface Comet { x: number; y: number; vx: number; vy: number; life: number }
interface Spark { x: number; y: number; vx: number; vy: number; life: number }
interface Planet { x: number; y: number; z: number; spin: number }

export interface FlightOptions {
  /** where the sprites live */
  spriteBase?: string;
  /** fewer stars and coarser clouds */
  low?: boolean;
  random?: () => number;
}

export class SpaceFlightEngine {
  W = ART_W;
  H = 220;
  // state (public for tests)
  stars: Star[] = [];
  rings: Ring[] = [];
  comets: Comet[] = [];
  sparks: Spark[] = [];
  planet: Planet | null = null;
  planetCooldown = 2;
  sub = 0;
  bassS = 0;
  speed = 0.22;
  kickPush = 0;
  boost = 0;
  pump = 0;
  shake = 0;
  flash = 0;
  /** Settings → Low motion: a slow drift instead of flight; no pump, shake, flash, rings or bursts. */
  lowMotion = false;
  travel = 0;
  kickCount = 0;
  voxWave = 0;
  vox = 0;
  steer = { x: 0, y: 0, tx: 0, ty: 0 };

  private rnd: () => number;
  private low: boolean;
  private base: string;
  private art: HTMLCanvasElement | null = null;
  private c: CanvasRenderingContext2D | null = null;
  private buf = new Float32Array(0);
  private planetImg: HTMLImageElement | null = null;
  private astroImg: HTMLImageElement | null = null;
  private time = 0;
  private hatsLevel = 0;

  constructor(opts: FlightOptions = {}) {
    this.rnd = opts.random ?? Math.random;
    this.low = !!opts.low;
    this.base = opts.spriteBase ?? '/visualizer/space/';
    const n = this.low ? 130 : 240;
    for (let i = 0; i < n; i++) this.stars.push(this.newStar(this.rnd()));
  }

  setLowQuality(low: boolean) {
    this.low = low;
  }

  private newStar(z = 1): Star {
    return { x: (this.rnd() * 2 - 1) * 1.4, y: (this.rnd() * 2 - 1) * 1.4, z: Math.max(0.03, z), tw: 0 };
  }

  /** Point the camera at a spot, -1…1 on each axis (0, 0 = straight ahead). */
  steerTo(x: number, y: number) {
    this.steer.tx = Math.max(-1, Math.min(1, x));
    this.steer.ty = Math.max(-1, Math.min(1, y));
  }

  boostNow() {
    this.boost = 1;
    this.pump = Math.max(this.pump, 0.8);
    this.rings.push({ r: 2, life: 1 });
    this.shake = Math.max(this.shake, 0.8);
  }

  /** Art height for a host of w×h: 160 across, as many down as the aspect needs. */
  static artHeight(w: number, h: number): number {
    if (w < 10 || h < 10) return 220;
    return Math.max(48, Math.min(420, Math.round((ART_W * h) / w)));
  }

  /** Advance the state one frame (no drawing). */
  simulate({ bands, bass, dt, time }: FlightInput) {
    const bd = (id: string) => bands?.find((x) => x.id === id);
    const sub = bd('sub');
    const kick = bd('kick');
    const snare = bd('snare');
    const hats = bd('hats');
    const vox = bd('vocal');
    const step = Math.min(Math.max(dt, 0), 0.05);
    this.time = time;
    this.hatsLevel = hats?.level ?? 0;
    this.vox = vox?.level ?? 0;

    this.sub += ((sub?.level ?? 0) + (sub?.env ?? 0) * 0.6 - this.sub) * Math.min(1, step * 4);
    this.bassS += (bass - this.bassS) * Math.min(1, step * 10);
    if (kick?.onset) {
      this.kickCount++;
      this.pump = 1;
      this.kickPush = 1;
      this.shake = Math.max(this.shake, 0.45);
      if (!this.lowMotion) {
        this.rings.push({ r: 3, life: 1 });
        if (this.rings.length > 6) this.rings.shift();
      }
    }
    if (snare?.onset) {
      this.flash = 1;
      const fromLeft = this.rnd() < 0.5;
      this.comets.push({
        x: fromLeft ? -10 : this.W + 10,
        y: this.rnd() * this.H * 0.6,
        vx: (fromLeft ? 1 : -1) * (170 + this.rnd() * 90) * (this.lowMotion ? 0.3 : 1),
        vy: (40 + this.rnd() * 50) * (this.lowMotion ? 0.3 : 1),
        life: 1.2,
      });
      if (this.comets.length > 4) this.comets.shift();
    }
    if (hats?.onset) for (let i = 0; i < 18; i++) this.stars[Math.floor(this.rnd() * this.stars.length)].tw = 1;
    if (vox?.onset && (vox.level ?? 0) > 0.55) this.voxWave = 0.7;
    this.voxWave = Math.max(0, this.voxWave - step);

    this.pump *= Math.exp(-step / 0.11);
    this.kickPush *= Math.exp(-step / 0.25);
    this.boost *= Math.exp(-step / 0.9);
    this.shake *= Math.exp(-step / 0.09);
    this.flash *= Math.exp(-step / 0.14);
    if (this.lowMotion) {
      this.pump = 0;
      this.shake = 0;
      this.flash = 0;
      this.kickPush = 0;
      this.boost = 0;
    }
    this.speed = this.lowMotion ? 0.05 + this.sub * 0.06 : 0.22 + this.sub * 0.9 + this.kickPush * 0.7 + this.boost * 2.6;
    this.travel += this.speed * step;
    const st = this.steer;
    st.x += (st.tx - st.x) * Math.min(1, step * 3);
    st.y += (st.ty - st.y) * Math.min(1, step * 3);

    // stars
    const dz = this.speed * step * 0.55;
    for (const s of this.stars) {
      s.z -= dz;
      s.tw *= Math.exp(-step / 0.15);
      if (s.z <= 0.03) Object.assign(s, this.newStar(1));
    }
    // rings
    for (const rg of this.rings) {
      rg.r += step * (110 + this.speed * 40);
      rg.life -= step * 1.6;
    }
    this.rings = this.rings.filter((r) => r.life > 0);
    // comets + sparks
    for (const cm of this.comets) {
      cm.life -= step;
      cm.x += cm.vx * step;
      cm.y += cm.vy * step;
      if (this.rnd() < 0.7) this.sparks.push({ x: cm.x, y: cm.y, vx: (this.rnd() - 0.5) * 40, vy: (this.rnd() - 0.5) * 40, life: 0.5 });
    }
    this.comets = this.comets.filter((cm) => cm.life > 0 && cm.x > -40 && cm.x < this.W + 40);
    for (const s of this.sparks) {
      s.life -= step;
      s.x += s.vx * step;
      s.y += s.vy * step;
    }
    this.sparks = this.sparks.filter((s) => s.life > 0).slice(-80);
    // planet
    this.planetCooldown -= step;
    if (!this.planet && this.planetCooldown <= 0) {
      this.planet = { x: (this.rnd() < 0.5 ? -1 : 1) * (0.35 + this.rnd() * 0.35), y: (this.rnd() - 0.4) * 0.5, z: 1, spin: 0 };
    }
    if (this.planet) {
      this.planet.z -= this.speed * step * 0.12;
      this.planet.spin += step * 2;
      if (this.planet.z < 0.08) this.endPlanet();
    }
  }

  private endPlanet() {
    this.planet = null;
    this.planetCooldown = 3 + this.rnd() * 4;
  }

  /** The camera's vanishing point and bank for the current steer. */
  view() {
    const { W, H, steer } = this;
    const bank = steer.x * 0.22;
    return { cx: W / 2 - steer.x * W * 0.22, cy: H * 0.44 - steer.y * H * 0.16, bank, F: W * 0.55 };
  }

  private add(x: number, y: number, r: number, g: number, b: number, a = 1) {
    x |= 0;
    y |= 0;
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) return;
    const i = (y * this.W + x) * 3;
    this.buf[i] += r * a;
    this.buf[i + 1] += g * a;
    this.buf[i + 2] += b * a;
  }

  private ensureCanvas(hostW: number, hostH: number): boolean {
    const H = SpaceFlightEngine.artHeight(hostW, hostH);
    if (!this.art) {
      if (typeof document === 'undefined') return false;
      this.art = document.createElement('canvas');
      this.c = this.art.getContext('2d', { willReadFrequently: true });
      this.planetImg = new Image();
      this.planetImg.src = `${this.base}ringed_planet_bass.png`;
      this.astroImg = new Image();
      this.astroImg.src = `${this.base}astronaut_on_moon.png`;
    }
    if (!this.c) return false;
    if (H !== this.H || this.buf.length === 0) {
      this.H = H;
      this.art.width = ART_W;
      this.art.height = H;
      this.buf = new Float32Array(ART_W * H * 3);
    }
    return true;
  }

  /** Draw the current state into the art canvas. Returns false when there's no canvas (SSR/tests). */
  draw(hostW: number, hostH: number): boolean {
    if (!this.ensureCanvas(hostW, hostH)) return false;
    const c = this.c!;
    const { W, H, buf } = this;
    const { cx, cy, bank, F } = this.view();
    const cosB = Math.cos(bank);
    const sinB = Math.sin(bank);
    const time = this.time;
    const st = this.steer;

    // background: deep gradient + glow at the vanishing point
    for (let y = 0; y < H; y++) {
      const t = y / H;
      const r0 = 4 + t * 14;
      const g0 = 4 + t * 16;
      const b0 = 14 + t * 40;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 3;
        const dx = (x - cx) / W;
        const dy = (y - cy) / W;
        const glow = Math.exp(-(dx * dx + dy * dy) * 18) * (18 + this.sub * 50 + this.pump * 70);
        buf[i] = r0 + glow * 0.55;
        buf[i + 1] = g0 + glow * 0.6;
        buf[i + 2] = b0 + glow;
      }
    }

    // nebula: two layers you fly through, sampled every 2 (or 4) art pixels
    const blk = this.low ? 4 : 2;
    const dens = 0.3 + this.sub * 0.7 + this.flash * 0.4;
    const thr = 0.6 - this.sub * 0.12;
    for (let y = 0; y < H; y += blk) {
      for (let x = 0; x < W; x += blk) {
        let px = x - cx;
        let py = y - cy;
        const rx = px * cosB - py * sinB;
        const ry = px * sinB + py * cosB;
        px = rx;
        py = ry;
        const dist = Math.hypot(px, py) + 0.001;
        let push = 0;
        for (const rg of this.rings) {
          const d = dist - rg.r;
          push += Math.exp(-d * d * 0.03) * rg.life * 5;
        }
        px += (px / dist) * push;
        py += (py / dist) * push;
        let R = 0;
        let G = 0;
        let B = 0;
        for (let L = 0; L < 2; L++) {
          const ph = (this.travel * 0.22 + L * 0.5) % 1; // 0 = far, 1 = passing the camera
          const freq = 0.012 + (1 - ph) * 0.036;
          const fade = Math.sin(Math.PI * ph);
          const n = fbm(px * freq + L * 31.7 + time * 0.02, py * freq + L * 11.3);
          const body = smooth(thr, thr + 0.22, n);
          if (body <= 0) continue;
          const core = smooth(thr + 0.12, thr + 0.34, n);
          const v = (body * 0.55 + core * 0.75) * fade * dens;
          if (L === 0) {
            R += v * 105;
            G += v * 42;
            B += v * 160;
          } else {
            R += v * 24;
            G += v * 118;
            B += v * 140;
          }
        }
        if (R + G + B === 0) continue;
        for (let oy = 0; oy < blk; oy++)
          for (let ox = 0; ox < blk; ox++) {
            const xx = x + ox;
            const yy = y + oy;
            if (xx >= W || yy >= H) continue;
            const i = (yy * W + xx) * 3;
            buf[i] += R;
            buf[i + 1] += G;
            buf[i + 2] += B;
          }
      }
    }

    // aurora (vocal)
    const v = this.vox;
    if (v > 0.12) {
      const amp = 4 + v * 8;
      const a = Math.min(1, (v - 0.12) * 1.5);
      for (let x = 0; x < W; x++) {
        const yc = H * 0.2 - st.y * 8 + Math.sin(x * 0.06 + time * 1.4) * amp + Math.sin(x * 0.15 - time * 0.9) * 3;
        const tint = (x / W + Math.sin(time * 0.3) * 0.2 + 1) % 1;
        for (let dy = -7; dy <= 7; dy++) {
          const k = Math.exp(-(dy * dy) / 10) * a;
          this.add(x - st.x * 10, yc + dy, 40 + tint * 120, 190 - tint * 60, 170 + tint * 40, k * 0.8);
        }
      }
    }

    // stars streaming past
    const streak = 1 + this.speed * 5;
    const dzStreak = this.speed * 0.0165 * streak; // ≈ one 30 ms frame of travel
    const sparkle = this.hatsLevel * 0.5;
    for (const s of this.stars) {
      const proj = (z: number) => {
        const x = (s.x / z) * F;
        const y = (s.y / z) * F;
        return [cx + x * cosB - y * sinB, cy + x * sinB + y * cosB];
      };
      const [x1, y1] = proj(s.z);
      if (x1 < -4 || y1 < -4 || x1 > W + 4 || y1 > H + 4) {
        Object.assign(s, this.newStar(1));
        continue;
      }
      const [x0, y0] = proj(Math.min(1.2, s.z + dzStreak));
      const bright = Math.min(1, (1.1 - s.z) * 1.1) + s.tw + sparkle * this.rnd();
      const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        this.add(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, 170, 190, 255, bright * (0.25 + 0.75 * t));
      }
      if (s.tw > 0.3) {
        this.add(x1 + 1, y1, 255, 250, 230, s.tw);
        this.add(x1 - 1, y1, 255, 250, 230, s.tw);
        this.add(x1, y1 + 1, 255, 250, 230, s.tw);
        this.add(x1, y1 - 1, 255, 250, 230, s.tw);
      }
    }

    // shockwave rings + the core at the vanishing point
    for (const rg of this.rings) {
      const n = Math.ceil(rg.r * 6.3);
      for (let k = 0; k < n; k++) {
        const ang = (k / n) * Math.PI * 2;
        this.add(cx + Math.cos(ang) * rg.r, cy + Math.sin(ang) * rg.r * 0.92, 255, 200, 130, rg.life * 0.7);
      }
    }
    for (let dy = -3; dy <= 3; dy++)
      for (let dx = -3; dx <= 3; dx++) {
        const k = Math.exp(-(dx * dx + dy * dy) / (1.5 + this.pump * 4)) * (0.5 + this.pump * 1.5);
        this.add(cx + dx, cy + dy, 255, 220, 150, k);
      }

    // comets + sparks
    for (const cm of this.comets) {
      const len = 20;
      const sp = Math.hypot(cm.vx, cm.vy);
      const nx = -cm.vx / sp;
      const ny = -cm.vy / sp;
      for (let k = 0; k < len; k++) this.add(cm.x + nx * k, cm.y + ny * k, 255, 230 - k * 4, 200 - k * 4, (1 - k / len) * 1.2);
      this.add(cm.x, cm.y, 255, 255, 255, 1.5);
    }
    for (const s of this.sparks) this.add(s.x, s.y, 255, 240, 200, s.life * 2);

    // buffer → canvas
    const img = c.createImageData(W, H);
    const d = img.data;
    for (let p = 0, q = 0; p < buf.length; p += 3, q += 4) {
      d[q] = buf[p] > 255 ? 255 : buf[p];
      d[q + 1] = buf[p + 1] > 255 ? 255 : buf[p + 1];
      d[q + 2] = buf[p + 2] > 255 ? 255 : buf[p + 2];
      d[q + 3] = 255;
    }
    c.putImageData(img, 0, 0);
    c.imageSmoothingEnabled = false;

    // planet (bass) flying past, throbbing
    const pl = this.planet;
    if (pl && this.planetImg?.complete && this.planetImg.naturalWidth) {
      const sc = Math.min(3.2, (0.22 / pl.z) * (1 + this.bassS * 0.22 + this.pump * 0.05));
      const px = cx + (pl.x / pl.z) * F * 0.35;
      const py = cy + (pl.y / pl.z) * F * 0.35;
      const w = 48 * sc;
      const h = 32 * sc;
      if (px < -w || px > W + w || py < -h || py > H + h) this.endPlanet();
      else {
        c.globalAlpha = Math.min(1, (1 - pl.z) * 3);
        c.drawImage(this.planetImg, (Math.floor(pl.spin) % 4) * 49, 0, 48, 32, Math.round(px - w / 2), Math.round(py - h / 2), Math.round(w), Math.round(h));
        c.globalAlpha = 1;
      }
    }
    // astronaut on the moon, floating in the foreground: bobs on kicks, waves with the voice.
    // Only when there's room: in a short strip (the player's inline visualizer) it would crowd the sky.
    if (H >= 170 && this.astroImg?.complete && this.astroImg.naturalWidth) {
      const af = this.sub > 0.8 ? 3 : this.voxWave > 0 ? 2 : this.kickCount % 2;
      const ax = 6 + st.x * 8 + Math.sin(time * 0.7) * 2;
      const ay = H - 66 + Math.sin(time * 1.1) * 3 + st.y * 6;
      c.drawImage(this.astroImg, af * 49, 0, 48, 48, Math.round(ax), Math.round(ay), 48, 48);
    }

    // palette snap with ordered dithering
    const out = c.getImageData(0, 0, W, H);
    const o = out.data;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const ofs = BAYER[((y & 3) << 2) | (x & 3)];
        const p = PAL_RGB[
          paletteIndex(
            Math.max(0, Math.min(255, o[i] + ofs)),
            Math.max(0, Math.min(255, o[i + 1] + ofs)),
            Math.max(0, Math.min(255, o[i + 2] + ofs)),
          )
        ];
        o[i] = p[0];
        o[i + 1] = p[1];
        o[i + 2] = p[2];
        o[i + 3] = 255;
      }
    c.putImageData(out, 0, 0);
    return true;
  }

  /** Scale the art onto the host canvas with the kick pump, shake and bank. */
  paint(ctx: CanvasRenderingContext2D, width: number, height: number) {
    if (!this.art) return;
    const z = 1 + this.pump * 0.065 + this.boost * 0.04;
    const sx = (this.rnd() - 0.5) * this.shake * 10;
    const sy = (this.rnd() - 0.5) * this.shake * 10;
    const { bank } = this.view();
    ctx.save();
    ctx.fillStyle = PALETTE[0];
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = false;
    ctx.translate(width / 2 + sx, height * 0.44 + sy);
    ctx.rotate((-bank * 8 * Math.PI) / 180);
    ctx.scale(z, z);
    ctx.translate(-width / 2, -height * 0.44);
    // cover the host (the art's aspect follows the host, so this is ~exact)
    ctx.drawImage(this.art, 0, 0, width, height);
    ctx.restore();
  }
}
