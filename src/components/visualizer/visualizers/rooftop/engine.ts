/**
 * Rooftop at dawn: pigeons on a city ledge while the sun comes up. Every part of the mix has a cast.
 *   hats  → the 10 pigeons peck in a cascade along the ledge
 *   snare → one pigeon flaps; on the strongest snares (≤ once per 7 s) the whole flock takes off,
 *           circles and lands again
 *   kick  → the AC units thump, steam puffs from the vent pipes in turn, the view pumps a little
 *   bass  → the water tower sways and the neon heart hums brighter
 *   sub   → skyline windows light up, more as the sub rises
 *   vocal → shirts on the laundry line flutter; a long loud note blows one away (back later)
 *   world → dawn: the sky warms from violet to pink to morning, the sun rises, clouds drift
 *
 * Everything is drawn in code as pixel art at 160×288 (no sprite files), then scaled to cover the
 * host with hard edges, keeping the ledge band in view. `simulate` (state) is apart from `draw`.
 */
import type { BandState } from '../../bands';

export const ART_W = 160;
export const ART_H = 288;
export const FOCUS_Y = 188;

const P = {
  night: '#1A1530', indigo: '#2B2350', violet: '#45367A', lilac: '#6E4E9E', mauve: '#A2659E', pink: '#E07B8C',
  peach: '#F6A97A', sand: '#FFD8A0', cream: '#FFF3DC', ink: '#22263A', slate: '#3A4058', steel: '#5E6680',
  grey: '#9097AE', pale: '#C9CEDB', teal: '#4FB3A9', deepTeal: '#2E6E6A',
};
const SKY_STAGES = [
  [P.night, P.indigo, P.indigo, P.violet, P.violet, P.lilac],
  [P.indigo, P.violet, P.lilac, P.mauve, P.pink, P.peach],
  [P.lilac, P.mauve, P.pink, P.peach, P.sand, P.cream],
];
const CLOUD = [P.violet, P.pink, P.cream];
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

// G: how far below the original layout everything from the skyline down sits, so the sky gets the
// top of a tall screen and our own roof doesn't fill the bottom
const G = 36;
const LEDGE_Y = 168 + G; // pigeons stand on it
const ROOF_Y = 176 + G;
const SKY_BOTTOM = 168 + G;
/** Seconds of play for the sky to go from pre-dawn to morning. */
export const DAWN_SECONDS = 200;
const PIGEON_X = Array.from({ length: 10 }, (_, i) => 3 + Math.round(i * 15.6));
const AC_X = [42, 94];
const PIPES = [34, 72, 124];
const BUILDINGS = [
  { x: -4, w: 26, top: 120 },
  { x: 20, w: 22, top: 150 },
  { x: 40, w: 18, top: 96 },
  { x: 56, w: 30, top: 128 },
  { x: 84, w: 16, top: 84 },
  { x: 98, w: 24, top: 112 },
  { x: 120, w: 22, top: 132 },
  { x: 140, w: 24, top: 104 },
].map((b) => ({ ...b, top: b.top + G }));

// Pigeon: an 8×5 body + a 4×4 head placed per pose. o outline · g body · h light · n neck · e eye · p beak
const BODY = ['..oooo..', '.ogggno.', 'ogghhgno', '.oggggo.', '..oooo..'];
const HEAD = ['.oo.', 'ogeo', 'oggp', '.oo.'];
const PIGEON_VARIANTS = [
  { g: P.grey, h: P.pale, n: P.teal },
  { g: P.pale, h: P.cream, n: P.grey },
  { g: P.steel, h: P.grey, n: P.deepTeal },
  { g: P.grey, h: P.cream, n: P.mauve },
];
const HEART = ['.oo...oo.', 'o..o.o..o', 'o...o...o', 'o.......o', '.o.....o.', '..o...o..', '...o.o...', '....o....'];

export interface BirdState { peckT: number; hopT: number; fly: null | { t: number; dur: number; dir: number; r: number } }
export interface Shirt { color: string; gone: number }
interface Puff { x: number; y: number; r: number; life: number }

export interface RooftopInput {
  bands: BandState[] | undefined;
  /** 0–1, the bass line's level (the kick band's level) */
  bass: number;
  dt: number;
  time: number;
}

/** 0 = pre-dawn, 1 = pink dawn, 2 = morning (by seconds played). */
export function dawnStage(played: number): number {
  return Math.min(2, Math.max(0, (played / DAWN_SECONDS) * 2));
}

export class RooftopEngine {
  // state (public for tests)
  played = 0;
  time = 0;
  hatCount = 0;
  birds: BirdState[] = PIGEON_X.map(() => ({ peckT: 9, hopT: 9, fly: null }));
  flockCool = 0;
  kickCount = 0;
  acHit = [9, 9];
  puffs: Puff[] = [];
  pump = 0;
  /** Settings → Low motion: the view doesn't pump (characters still react). */
  lowMotion = false;
  bassS = 0;
  sub = 0;
  vox = 0;
  voxHigh = 0;
  blowCool = 0;
  shirts: Shirt[] = [P.pink, P.teal, P.sand, P.pale, P.mauve].map((color) => ({ color, gone: 0 }));
  blown: { i: number; t: number } | null = null;
  fanAngle = 0;
  flapPhase = 0;

  private rnd: () => number;
  private art: HTMLCanvasElement | null = null;
  private c: CanvasRenderingContext2D | null = null;
  private skyKey = -1;
  private sky: ImageData | null = null;
  private windowRank: number[][] = [];

  constructor(opts: { random?: () => number } = {}) {
    this.rnd = opts.random ?? Math.random;
    // fixed window order per building, so the same windows come on first every time
    let seed = 99;
    const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    this.windowRank = BUILDINGS.map((b) => {
      const cols = Math.max(1, Math.floor((b.w - 4) / 4));
      const rows = Math.max(1, Math.floor((SKY_BOTTOM - b.top - 6) / 5));
      return Array.from({ length: cols * rows }, () => r());
    });
  }

  /** Fraction of skyline windows lit: a few at rest, most when the sub is up. */
  litFraction(): number {
    return 0.06 + Math.min(1, this.sub) * 0.8;
  }

  simulate({ bands, bass, dt, time }: RooftopInput) {
    const b = (id: string) => bands?.find((x) => x.id === id);
    const sub = b('sub');
    const kick = b('kick');
    const snare = b('snare');
    const hats = b('hats');
    const voxB = b('vocal');
    const step = Math.min(Math.max(dt, 0), 0.05);
    this.time = time;
    this.played += step;

    if (hats?.onset) {
      const bird = this.birds[this.hatCount % this.birds.length];
      if (!bird.fly) bird.peckT = 0;
      this.hatCount++;
    }
    this.flockCool -= step;
    if (snare?.onset) {
      if ((snare.level ?? 0) > 0.75 && this.flockCool <= 0) {
        this.flockCool = 7;
        this.birds.forEach((bd, i) => (bd.fly = { t: -i * 0.04, dur: 2.6 + this.rnd() * 0.8, dir: i % 2 ? 1 : -1, r: 18 + this.rnd() * 22 }));
      } else {
        const grounded = this.birds.filter((bd) => !bd.fly);
        if (grounded.length) grounded[Math.floor(this.rnd() * grounded.length)].hopT = 0;
      }
    }
    for (const bd of this.birds) {
      bd.peckT += step;
      bd.hopT += step;
      if (bd.fly) {
        bd.fly.t += step;
        if (bd.fly.t >= bd.fly.dur) bd.fly = null;
      }
    }
    this.flapPhase += step * 14;

    if (kick?.onset) {
      this.acHit[this.kickCount % 2] = 0;
      const px = PIPES[this.kickCount % PIPES.length];
      this.puffs.push({ x: px + 2, y: ROOF_Y - 20, r: 2, life: 1 });
      if (this.puffs.length > 10) this.puffs.shift();
      this.kickCount++;
      this.pump = 1;
    }
    this.pump *= Math.exp(-step / 0.12);
    this.acHit = this.acHit.map((t) => t + step);
    for (const p of this.puffs) {
      p.life -= step * 0.9;
      p.y -= step * 14;
      p.r += step * 6;
      p.x += step * 4;
    }
    this.puffs = this.puffs.filter((p) => p.life > 0);
    this.fanAngle += step * (6 + this.pump * 20);

    this.bassS += (bass - this.bassS) * Math.min(1, step * 10);
    this.sub += ((sub?.level ?? 0) + (sub?.env ?? 0) * 0.4 - this.sub) * Math.min(1, step * 4);

    const v = voxB?.level ?? 0;
    this.vox += (v - this.vox) * Math.min(1, step * (v > this.vox ? 6 : 1.5));
    this.voxHigh = this.vox > 0.75 ? this.voxHigh + step : 0;
    this.blowCool -= step;
    if (this.voxHigh > 0.8 && this.blowCool <= 0 && !this.blown) {
      const here = this.shirts.map((s, i) => (s.gone <= 0 ? i : -1)).filter((i) => i >= 0);
      if (here.length > 1) {
        const i = here[Math.floor(this.rnd() * here.length)];
        this.shirts[i].gone = 12;
        this.blown = { i, t: 0 };
        this.blowCool = 9;
      }
    }
    if (this.blown) {
      this.blown.t += step;
      if (this.blown.t > 3) this.blown = null;
    }
    for (const s of this.shirts) s.gone = Math.max(0, s.gone - step);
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

  private skyImage(stage: number): ImageData {
    const key = Math.round(stage * 32);
    if (this.sky && key === this.skyKey) return this.sky;
    this.skyKey = key;
    const s = key / 32;
    const lo = Math.min(1, Math.floor(s));
    const mix = s - lo;
    const img = this.c!.createImageData(ART_W, SKY_BOTTOM);
    const rgb = (h: string) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const stages = SKY_STAGES.map((st) => st.map(rgb));
    for (let y = 0; y < SKY_BOTTOM; y++) {
      const t = (y / SKY_BOTTOM) * 5;
      const i = Math.min(4, Math.floor(t));
      const f = t - i;
      for (let x = 0; x < ART_W; x++) {
        const th = BAYER[((y & 3) << 2) | (x & 3)];
        const th2 = BAYER[(((y + 2) & 3) << 2) | ((x + 1) & 3)];
        const stg = stages[mix > th2 ? lo + 1 : lo];
        const col = stg[f > th ? i + 1 : i];
        const o = (y * ART_W + x) * 4;
        img.data[o] = col[0];
        img.data[o + 1] = col[1];
        img.data[o + 2] = col[2];
        img.data[o + 3] = 255;
      }
    }
    this.sky = img;
    return img;
  }

  private drawPigeon(x: number, y: number, v: (typeof PIGEON_VARIANTS)[number], pose: 'idle' | 'bob' | 'peck' | 'crouch', flip = false) {
    const map: Record<string, string> = { o: P.night, g: v.g, h: v.h, n: v.n, e: P.night, p: P.pink };
    const put = (cx: number, cy: number, ch: string) => {
      if (ch === '.') return;
      const xx = flip ? x + 9 - cx : x + cx;
      this.px(xx, y + cy, map[ch]);
    };
    const by = pose === 'crouch' ? 4 : 3;
    BODY.forEach((row, ry) => [...row].forEach((ch, rx) => put(rx, by + ry, ch)));
    const head = pose === 'peck' ? [6, 4] : pose === 'bob' ? [5, 1] : pose === 'crouch' ? [5, 2] : [5, 0];
    HEAD.forEach((row, ry) => [...row].forEach((ch, rx) => put(head[0] + rx, head[1] + ry, ch)));
    put(3, 8, 'p');
    put(5, 8, 'p');
  }

  private drawFlying(x: number, y: number, v: (typeof PIGEON_VARIANTS)[number], up: boolean, flip: boolean) {
    const s = flip ? -1 : 1;
    this.px(x - 3, y, P.night, 7, 3);
    this.px(x - 2, y + 1, v.g, 5, 1);
    this.px(x + s * 3, y - 1, P.night, 2, 2);
    this.px(x + s * 4, y, P.pink);
    const wy = up ? -3 : 2;
    for (let k = 0; k < 3; k++) {
      this.px(x - 1 - k, y + Math.sign(wy) * k + (up ? 0 : 1), v.h);
      this.px(x + 1 + k, y + Math.sign(wy) * k + (up ? 0 : 1), v.h);
    }
  }

  private drawShirt(x: number, y: number, col: string, flutter: number, phase: number) {
    // 8 wide × 9 tall; the hem sways more than the shoulders
    for (let r = 0; r < 9; r++) {
      const off = Math.round(Math.sin(phase + r * 0.5) * flutter * (r / 8));
      const w = r < 3 ? 8 : 6;
      const x0 = x + (r < 3 ? 0 : 1) + off;
      this.px(x0, y + r, P.night, w, 1);
      if (r > 0 && r < 8) this.px(x0 + 1, y + r, col, w - 2, 1);
    }
    this.px(x + 3, y - 1, P.pale); // peg
  }

  draw(): boolean {
    if (!this.ensure()) return false;
    const c = this.c!;
    const time = this.time;
    const stage = dawnStage(this.played);
    c.imageSmoothingEnabled = false;
    c.putImageData(this.skyImage(stage), 0, 0);

    // sun, rising behind the skyline
    const sunY = SKY_BOTTOM + 4 - (stage / 2) * 150;
    for (let dy = -10; dy <= 10; dy++)
      for (let dx = -10; dx <= 10; dx++) {
        const d = Math.hypot(dx, dy);
        const th = BAYER[(((dy + 16) & 3) << 2) | ((dx + 16) & 3)];
        if (d < 7) this.px(118 + dx, sunY + dy, P.cream);
        else if (d < 9) this.px(118 + dx, sunY + dy, P.sand);
        else if (d < 10.5 && th < 0.5) this.px(118 + dx, sunY + dy, P.peach);
      }
    // drifting clouds
    const cloud = CLOUD[Math.min(2, Math.round(stage))];
    [[20, 34, 40], [90, 58, 52], [40, 86, 30]].forEach(([x0, y0, w], k) => {
      const x = ((x0 + time * (1.5 + k * 0.6)) % (ART_W + 60)) - 50;
      this.px(x, y0, cloud, w, 2);
      this.px(x + 6, y0 - 1, cloud, w - 16, 1);
    });

    // skyline: buildings, lit windows (sub), the water tower (bass) and the neon heart (bass)
    const lit = this.litFraction();
    BUILDINGS.forEach((bd, bi) => {
      this.px(bd.x, bd.top, P.ink, bd.w, SKY_BOTTOM - bd.top);
      this.px(bd.x, bd.top, P.slate, bd.w, 1);
      const cols = Math.max(1, Math.floor((bd.w - 4) / 4));
      const ranks = this.windowRank[bi];
      ranks.forEach((rk, k) => {
        const cx = k % cols;
        const ry = Math.floor(k / cols);
        const wx = bd.x + 3 + cx * 4;
        const wy = bd.top + 4 + ry * 5;
        if (wy > SKY_BOTTOM - 4) return;
        this.px(wx, wy, rk < lit ? (rk < lit * 0.3 ? P.sand : P.peach) : P.night, 2, 2);
      });
    });
    // water tower on building 1
    const sway = Math.sin(time * 1.7) * (0.5 + this.bassS * 2.5);
    const tx = 22 + sway;
    for (const lx of [24, 36]) this.px(lx, 132 + G, P.night, 1, 18);
    this.px(Math.round(tx), 108 + G, P.night, 18, 24);
    this.px(Math.round(tx) + 1, 109 + G, P.slate, 16, 22);
    this.px(Math.round(tx) + 1, 114 + G, P.steel, 16, 1);
    this.px(Math.round(tx) + 1, 124 + G, P.steel, 16, 1);
    for (let k = 0; k < 6; k++) this.px(Math.round(tx) + 9 - k - 1, 102 + G + k, P.night, 2 + k * 2, 1);
    // neon heart on building 6
    const glow = this.bassS;
    const tube = glow > 0.6 ? P.pink : glow > 0.3 ? P.mauve : P.slate;
    this.px(121, 113 + G, P.night, 15, 13);
    this.px(122, 114 + G, P.indigo, 13, 11);
    for (const lx of [124, 132]) this.px(lx, 126 + G, P.night, 1, 6);
    HEART.forEach((row, ry) =>
      [...row].forEach((ch, rx) => {
        if (ch !== 'o') return;
        if (glow > 0.6)
          for (const [gx, gy] of [[-1, 0], [1, 0], [0, -1], [0, 1]])
            if (BAYER[(((ry + gy) & 3) << 2) | ((rx + gx) & 3)] < 0.5) this.px(124 + rx + gx, 116 + G + ry + gy, P.lilac);
        this.px(124 + rx, 116 + G + ry, tube);
      }),
    );

    // laundry line (vocal)
    for (const lx of [8, 150]) this.px(lx, 118 + G, P.night, 2, ROOF_Y - 118 - G);
    const sagAt = (x: number) => 120 + G + Math.round(Math.sin(((x - 9) / 141) * Math.PI) * 5);
    for (let x = 9; x < 150; x++) this.px(x, sagAt(x), P.slate);
    const flutter = 0.4 + this.vox * 3;
    const phase = time * (3 + this.vox * 9);
    this.shirts.forEach((s, i) => {
      const x = 22 + i * 26;
      if (s.gone > 0 && !(this.blown?.i === i)) return;
      if (this.blown?.i === i) {
        const t = this.blown.t;
        this.drawShirt(x + t * 50, sagAt(x) + 1 - t * 40 + Math.sin(t * 8) * 3, s.color, 3, t * 12);
        return;
      }
      this.drawShirt(x, sagAt(x) + 1, s.color, flutter, phase + i);
    });

    // ledge
    this.px(0, LEDGE_Y, P.pale, ART_W, 1);
    this.px(0, LEDGE_Y + 1, P.grey, ART_W, 2);
    this.px(0, LEDGE_Y + 3, P.steel, ART_W, 5);
    for (let x = 4; x < ART_W; x += 12) this.px(x, LEDGE_Y + 3, P.slate, 1, 5);

    // pigeons (hats peck cascade, snare hop / flock)
    this.birds.forEach((bd, i) => {
      const v = PIGEON_VARIANTS[i % 4];
      const x = PIGEON_X[i];
      const y = LEDGE_Y - 9;
      const flip = i % 3 === 1;
      if (bd.fly && bd.fly.t > 0) {
        const k = bd.fly.t / bd.fly.dur;
        const ang = k * Math.PI * 2 * bd.fly.dir;
        const lift = Math.sin(k * Math.PI);
        const fx = x + 5 + Math.sin(ang) * bd.fly.r * lift;
        const fy = y + 4 - lift * (40 + bd.fly.r) + (1 - Math.cos(ang)) * 4 * lift;
        this.drawFlying(fx, fy, v, Math.floor(this.flapPhase + i) % 2 === 0, Math.cos(ang) * bd.fly.dir < 0);
        return;
      }
      if (bd.hopT < 0.25) {
        const hop = Math.sin((bd.hopT / 0.25) * Math.PI) * 4;
        this.drawFlying(x + 5, y + 5 - hop, v, Math.floor(bd.hopT * 30) % 2 === 0, flip);
        return;
      }
      const pose = bd.peckT < 0.09 ? 'peck' : bd.peckT < 0.18 ? 'crouch' : Math.floor(time * 2 + i * 0.7) % 4 === 0 ? 'bob' : 'idle';
      this.drawPigeon(x, y, v, pose, flip);
    });

    // our roof, AC units + vent pipes (kick)
    for (let y = ROOF_Y; y < ART_H; y++) {
      const shade = y < ROOF_Y + 2 ? P.slate : P.ink;
      this.px(0, y, shade, ART_W, 1);
      if (y > ROOF_Y + 3 && y % 3 === 0) for (let x = (y * 7) % 11; x < ART_W; x += 11) this.px(x, y, P.slate);
    }
    // a puddle with the sky (and sun) in it
    const puddle = [[14, 20], [6, 36], [2, 44], [4, 42], [10, 30]];
    const sky = SKY_STAGES[Math.min(2, Math.round(stage))];
    puddle.forEach(([x0, w], r) => {
      this.px(50 + x0, 248 + r, P.slate, w, 1);
      if (w > 6) this.px(52 + x0, 248 + r, r < 2 ? sky[4] : sky[3], w - 4, 1);
    });
    this.px(70, 250, P.sand, 6, 1);
    for (const px of PIPES) {
      this.px(px, ROOF_Y - 16, P.night, 5, 18);
      this.px(px + 1, ROOF_Y - 15, P.steel, 3, 16);
      this.px(px - 1, ROOF_Y - 18, P.night, 7, 3);
      this.px(px, ROOF_Y - 17, P.grey, 5, 1);
    }
    AC_X.forEach((x, i) => {
      const t = this.acHit[i];
      const jolt = t < 0.06 ? -2 : t < 0.12 ? -1 : 0;
      const y = ROOF_Y - 2 + jolt;
      this.px(x, y, P.night, 24, 18);
      this.px(x + 1, y + 1, P.grey, 22, 16);
      this.px(x + 1, y + 1, P.pale, 22, 1);
      this.px(x + 2, y + 3, P.steel, 12, 12);
      for (let k = 0; k < 6; k++) this.px(x + 16, y + 3 + k * 2, P.steel, 5, 1);
      // fan blades
      const cx = x + 8;
      const cy = y + 9;
      const a = this.fanAngle + i;
      for (let r = 1; r <= 5; r++)
        for (const off of [0, Math.PI / 2, Math.PI, Math.PI * 1.5])
          this.px(cx + Math.cos(a + off) * r, cy + Math.sin(a + off) * r, P.slate);
      this.px(cx - 1, cy - 1, P.night, 2, 2);
      this.px(x + 2, y + 18, P.night, 3, 1);
      this.px(x + 19, y + 18, P.night, 3, 1);
    });
    // steam puffs
    for (const p of this.puffs) {
      const col = p.life > 0.6 ? P.cream : p.life > 0.3 ? P.pale : P.grey;
      for (let dy = -p.r; dy <= p.r; dy++)
        for (let dx = -p.r; dx <= p.r; dx++)
          if (dx * dx + dy * dy <= p.r * p.r && BAYER[(((Math.round(p.y + dy)) & 3) << 2) | ((Math.round(p.x + dx)) & 3)] < p.life)
            this.px(p.x + dx, p.y + dy, col);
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
    const { s, dx, dy, dw, dh } = RooftopEngine.cover(width, height);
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
