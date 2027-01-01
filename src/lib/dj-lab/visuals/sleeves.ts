/**
 * Sleeves, as in the iPhone app (NativeSleevesScene.swift): record sleeves dealt out over a table, run after run,
 * seen from above. The snare starts a run, hats deal a few sleeves, the bass twists the run, the kick takes you a
 * step closer, a voice pulls the title out of the paper. The top sleeve of each run is the song's cover. A finger
 * deals them itself. Only the run being dealt is drawn anew each frame; a finished one becomes a picture.
 */
import type { Moment } from './hits';

interface Sheet { x: number; y: number; size: number; angle: number }
interface Run {
  sheets: Sheet[];
  heading: number;
  turn: number;
  spin: number;
  turnTo: number;
  spinTo: number;
  step: number;
  grow: number;
  tone: number;
  depth: number;
  /** the camera when it began */
  zoom: number;
  roll: number;
  owed: number;
  finished: boolean;
  picture?: { image: HTMLCanvasElement; x: number; y: number; w: number; h: number };
}
interface Letter { char: string; x: number; y: number }
type Ctx = CanvasRenderingContext2D;
type Point = { x: number; y: number };

export interface SleevesSong { title: string; cover?: CanvasImageSource }

export const LONGEST = 46;
export const MOST = 10;
const TAU = Math.PI * 2;
/** a finished picture covers a little more than the screen, for when the table turns */
const MARGIN = 1.16;
const FONT = '"Futura-CondensedExtraBold", "Futura Condensed ExtraBold", Impact, "Arial Narrow", sans-serif';

const smooth = (x: number) => {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
};
const push = (since: number, rise: number, fall: number) => (since < rise ? smooth(since / rise) : Math.exp(-(since - rise) / fall));
const grey = (r: number, g: number, b: number, a = 1) => `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;

export class Sleeves {
  readonly runs: Run[] = [];
  private w = 0;
  private h = 0;
  private light: boolean;
  private zoom = 0;
  private zoomSpeed = 0;
  private roll = 0;
  private nudge = 0;
  private sinceRun = 0;
  private wasHeld = false;
  private letters: Letter[] = [];
  private lettersFor = '';
  private point = 0;
  private flewAt = 0;
  private pull = 0;

  constructor(light = true, private random: () => number = Math.random) {
    this.light = light;
  }

  private between(lo: number, hi: number) {
    return lo + (hi - lo) * this.random();
  }

  setLight(light: boolean) {
    if (light === this.light) return;
    this.light = light;
    for (const r of this.runs) r.picture = undefined;
  }

  move(now: Moment, w: number, h: number) {
    if (w !== this.w || h !== this.h) this.lay(w, h);
    if (now.kicked) this.zoomSpeed += 0.2;
    this.nudge = 0.05 * push(now.kick, 0.025, 0.11);
    this.zoomSpeed *= Math.exp(-now.dt / 0.075);
    this.zoom += (this.zoomSpeed + 0.022 + 0.018 * now.energy + 0.1 * now.held) * now.dt;
    this.roll += (0.03 * Math.sin(now.t * 0.21) + 0.012) * now.dt;
    this.sinceRun += now.dt;
    const last = this.runs.at(-1);
    if (now.plucked && last) {
      // each bass note bends it another way, and never by nothing
      const way = last.spinTo > 0 ? -1 : 1;
      last.spinTo = way * this.between(0.03, 0.17);
      last.turnTo = (this.random() < 0.6 ? way : -way) * this.between(0.01, 0.09);
    }
    if (now.dropped) {
      for (let n = 0; n < 2; n++) {
        const run = this.begin();
        for (let i = 0; i < LONGEST / 2; i++) this.deal(run);
      }
      this.flewAt = now.t;
    }
    // a song without a snare still gets new runs, on its kick where it has one
    const full = (this.runs.at(-1)?.sheets.length ?? 0) >= LONGEST;
    if (!now.finger && ((now.snared && this.sinceRun > 0.25) || (full && (now.kicked || this.sinceRun > 1.6)) || this.sinceRun > 6)) this.begin();
    if (now.finger) this.dealTo(now.finger);
    this.wasHeld = !!now.finger;
    const run = this.runs.at(-1);
    if (run && run.sheets.length < LONGEST) {
      run.owed += (10 + 18 * now.energy) * (1 - 0.7 * now.calm) * now.dt + (now.hatted ? 6 : 0) + 22 * now.held * now.dt;
      for (let n = Math.min(3, Math.floor(run.owed)); n > 0 && run.sheets.length < LONGEST; n--) {
        const top = run.sheets.at(-1)!;
        if (this.wasHeld) this.deal(run, top);
        else this.deal(run);
        run.owed -= 1;
      }
    }
    const voice = now.voice * now.voice;
    this.pull += (voice - this.pull) * (1 - Math.exp(-now.dt / (voice > this.pull ? 0.045 : 0.16)));
  }

  /** One sleeve further: along the run's bend, or straight on to a place. */
  private deal(run: Run, to?: Point) {
    const last = run.sheets.at(-1)!;
    let way = run.step;
    run.spin += (run.spinTo - run.spin) * 0.16;
    if (to) {
      const far = Math.hypot(to.x - last.x, to.y - last.y);
      way = Math.min(way, far);
      if (far > 1) run.heading = Math.atan2(to.y - last.y, to.x - last.x);
    } else {
      run.turn += (run.turnTo - run.turn) * 0.16;
      run.heading += run.turn;
    }
    run.sheets.push({ x: last.x + Math.cos(run.heading) * way, y: last.y + Math.sin(run.heading) * way, size: last.size * run.grow, angle: last.angle + run.spin });
  }

  private dealTo(finger: Point) {
    const middle = { x: finger.x - this.w / 2, y: finger.y - this.h / 2 };
    if (!this.wasHeld) this.begin(middle);
    for (let n = 0; n < 5; n++) {
      const run = this.runs.at(-1)!;
      const last = run.sheets.at(-1)!;
      const { close, turned } = this.seen(run);
      const c = Math.cos(-turned) / close;
      const s = Math.sin(-turned) / close;
      const to = { x: middle.x * c - middle.y * s, y: middle.x * s + middle.y * c };
      if ((to.x - last.x) ** 2 + (to.y - last.y) ** 2 <= run.step ** 2 * 0.8) return;
      if (run.sheets.length < LONGEST) this.deal(run, to);
      else {
        const k = Math.cos(turned) * close;
        const l = Math.sin(turned) * close;
        this.begin({ x: last.x * k - last.y * l, y: last.x * l + last.y * k });
      }
    }
  }

  /** The table when the scene opens: full already. */
  private lay(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.lettersFor = '';
    this.runs.length = 0;
    for (let n = 0; n < 8; n++) {
      const run = this.begin();
      while (run.sheets.length < LONGEST) this.deal(run);
    }
  }

  private begin(at?: Point): Run {
    const before = this.runs.at(-1);
    if (before) before.finished = true;
    const { w, h } = this;
    const from = this.between(0, TAU);
    // from outside, across the middle or near it
    const start = at ?? { x: Math.cos(from) * w * 0.62, y: Math.sin(from) * h * 0.56 };
    const aim = { x: this.between(-0.22, 0.22) * w, y: this.between(-0.24, 0.24) * h };
    const size = Math.min(w, h * 0.62) * (at ? this.between(0.26, 0.34) : this.between(0.3, 0.66));
    const way = this.random() < 0.5 ? -1 : 1;
    const turn = way * this.between(0, 0.05);
    const spin = way * this.between(0.01, 0.1);
    const run: Run = {
      sheets: [{ ...start, size, angle: this.between(0, Math.PI / 2) }],
      heading: Math.atan2(aim.y - start.y, aim.x - start.x),
      turn,
      spin,
      turnTo: turn,
      spinTo: spin,
      step: size * this.between(0.055, 0.105) + 3,
      grow: this.between(0.99, 1.014),
      tone: this.random(),
      depth: this.between(0.75, 1.3),
      zoom: this.zoom,
      roll: this.roll,
      owed: 1,
      finished: false,
    };
    this.runs.push(run);
    this.sinceRun = 0;
    if (this.runs.length > MOST) this.runs.splice(0, this.runs.length - MOST);
    return run;
  }

  /** How a run is seen now: it has come closer since it began. */
  private seen(run: Run) {
    return { close: Math.exp((this.zoom + this.nudge - run.zoom) * run.depth), turned: (this.roll - run.roll) * run.depth };
  }

  private paper(tone: number) {
    const k = 0.045 * tone;
    if (this.light) return grey(0.985 * (1 - k), 0.98 * (1 - k), 0.965 * (1 - k));
    return grey(0.055 + 0.945 * k, 0.056 + 0.944 * k, 0.068 + 0.932 * k);
  }

  private ink() {
    return this.light ? grey(0.09, 0.09, 0.1) : grey(0.8, 0.81, 0.86);
  }

  /** `ctx` is scaled to points already; `pixels`: of them a point. */
  draw(ctx: Ctx, now: Moment, song: SleevesSong, pixels: number) {
    const { w, h } = this;
    ctx.fillStyle = this.paper(0.2);
    ctx.fillRect(0, 0, w, h);
    this.runs.forEach((run, i) => {
      const { close, turned } = this.seen(run);
      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.rotate(turned);
      ctx.scale(close, close);
      if (run.finished) run.picture ??= this.paint(run, ctx.canvas.ownerDocument, pixels);
      if (run.picture) ctx.drawImage(run.picture.image, run.picture.x, run.picture.y, run.picture.w, run.picture.h);
      else this.drawSheets(ctx, run);
      this.drawCover(ctx, run.sheets.at(-1)!, song.cover, i === this.runs.length - 1 ? push(now.kick, 0.02, 0.1) : 0);
      ctx.restore();
    });
    this.drawTitle(ctx, now, song.title);
  }

  /** First the outer line around all of them, then the sheets themselves on top. */
  private drawSheets(ctx: Ctx, run: Run) {
    ctx.fillStyle = this.paper(run.tone);
    ctx.strokeStyle = this.ink();
    for (const more of [3.2, 0]) {
      ctx.lineWidth = more ? 0.9 : 0.6;
      for (const s of run.sheets) {
        const r = s.size / 2 + more;
        const c = Math.cos(s.angle) * r;
        const d = Math.sin(s.angle) * r;
        ctx.beginPath();
        ctx.moveTo(s.x - c + d, s.y - d - c);
        ctx.lineTo(s.x + c + d, s.y + d - c);
        ctx.lineTo(s.x + c - d, s.y + d + c);
        ctx.lineTo(s.x - c - d, s.y - d + c);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  /** A finished run as one picture, no larger than what it covers. */
  private paint(run: Run, doc: Document, pixels: number) {
    const edge = { x: (this.w / 2) * MARGIN, y: (this.h / 2) * MARGIN };
    const reach = (s: Sheet) => s.size * 0.71 + 5;
    const x = Math.max(-edge.x, Math.min(...run.sheets.map((s) => s.x - reach(s))));
    const y = Math.max(-edge.y, Math.min(...run.sheets.map((s) => s.y - reach(s))));
    const w = Math.max(1, Math.min(edge.x, Math.max(...run.sheets.map((s) => s.x + reach(s)))) - x);
    const h = Math.max(1, Math.min(edge.y, Math.max(...run.sheets.map((s) => s.y + reach(s)))) - y);
    const image = doc.createElement('canvas');
    image.width = Math.ceil(w * pixels);
    image.height = Math.ceil(h * pixels);
    const c = image.getContext('2d');
    if (!c) return undefined;
    c.scale(image.width / w, image.height / h);
    c.translate(-x, -y);
    this.drawSheets(c, run);
    return { image, x, y, w, h };
  }

  private drawCover(ctx: Ctx, s: Sheet, cover: CanvasImageSource | undefined, hit: number) {
    const r = (s.size / 2) * (1 + 0.07 * hit);
    ctx.translate(s.x, s.y);
    ctx.rotate(s.angle);
    ctx.fillStyle = `rgba(0,0,0,${this.light ? 0.16 : 0.5})`;
    ctx.fillRect(-r + 2.5, -r + 3.5, 2 * r, 2 * r);
    if (cover) ctx.drawImage(cover, -r, -r, 2 * r, 2 * r);
    else {
      // no cover: a plain sleeve in the scene's own colours
      const both = ctx.createLinearGradient(-r, -r, r, r);
      both.addColorStop(0, 'rgb(255,92,56)');
      both.addColorStop(1, 'rgb(77,179,255)');
      ctx.fillStyle = both;
      ctx.fillRect(-r, -r, 2 * r, 2 * r);
      ctx.strokeStyle = 'rgba(255,255,255,.85)';
      ctx.lineWidth = Math.max(1, r * 0.05);
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.66, 0, TAU);
      ctx.stroke();
    }
    ctx.strokeStyle = this.ink();
    ctx.lineWidth = 0.9;
    ctx.strokeRect(-r, -r, 2 * r, 2 * r);
  }

  /** Up to four lines of about the same length, as large as they fit. */
  private setTitle(ctx: Ctx, title: string) {
    const { w, h } = this;
    this.letters = [];
    const words = title.toUpperCase().split(/\s+/).filter(Boolean);
    if (!words.length) return;
    const whole = words.join(' ').length;
    const wanted = Math.max(1, Math.min(4, Math.ceil(whole / 11)));
    const room = Math.max(Math.max(...words.map((x) => x.length)), Math.floor(whole / wanted) + 1);
    const lines = [''];
    for (const word of words) {
      const line = lines[lines.length - 1];
      if (!line) lines[lines.length - 1] = word;
      else if (lines.length < wanted && line.length + 1 + word.length > room) lines.push(word);
      else lines[lines.length - 1] = `${line} ${word}`;
    }
    const tall = h > w;
    ctx.font = `800 100px ${FONT}`;
    const widest = Math.max(1, ...lines.map((l) => ctx.measureText(l).width));
    this.point = Math.min((100 * w * (tall ? 0.84 : 0.42)) / widest, h * (tall ? 0.115 : 0.22), (h * 0.34) / lines.length);
    const high = this.point * 0.98;
    const bottom = h * (tall ? 0.845 : 0.8) - high * (lines.length - 1);
    ctx.font = `800 ${this.point}px ${FONT}`;
    lines.forEach((line, row) => {
      let before = '';
      for (const char of line) {
        if (char !== ' ') {
          const x = ctx.measureText(before).width + ctx.measureText(char).width / 2;
          this.letters.push({ char, x: w * (tall ? 0.08 : 0.07) + x, y: bottom + high * row - this.point * 0.36 });
        }
        before += char;
      }
    });
  }

  /** A voice pulls the letters up toward you and they leave a trail; with the song, and on a drop, they fly out of a spiral. */
  private drawTitle(ctx: Ctx, now: Moment, title: string) {
    if (this.lettersFor !== title) {
      this.lettersFor = title;
      this.setTitle(ctx, title);
      this.flewAt = now.t;
    }
    if (!this.letters.length) return;
    const eye = { x: this.w * 0.52, y: this.h * 0.4 };
    const since = now.t - this.flewAt;
    const each = (back: number, paint: (char: string) => void) => {
      this.letters.forEach((l, order) => {
        const u = Math.min(1, (since - order * 0.035 - 0.42 * back) / 1.25);
        if (u <= 0 || (back > 0 && u >= 1 && this.pull < 0.02)) return;
        const k = smooth(u);
        const turned = -((1 - k) ** 1.35) * 5.6;
        const deep = 0.42 * this.pull * back;
        const far = Math.hypot(l.x - eye.x, l.y - eye.y) * k * (1 - deep);
        const a = Math.atan2(l.y - eye.y, l.x - eye.x) + turned;
        const scale = (0.12 + 0.88 * k) * (1 - deep);
        ctx.save();
        ctx.translate(eye.x + Math.cos(a) * far, eye.y + Math.sin(a) * far);
        ctx.rotate(turned);
        ctx.scale(scale, scale);
        ctx.translate(0, this.point * 0.36);
        paint(l.char);
        ctx.restore();
      });
    };
    ctx.save();
    ctx.font = `800 ${this.point}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    const ink = this.ink();
    const paper = this.paper(0);
    const line = (colour: string, width: number) => (char: string) => {
      ctx.strokeStyle = colour;
      ctx.lineWidth = width;
      ctx.strokeText(char, 0, 0);
    };
    // all trails from the far end on, then the letters: no line of the title hides another
    const copies = Math.max(5, Math.min(15, Math.floor(210 / this.letters.length)));
    for (let k = copies; k > 0; k--) {
      each(k / copies, (char) => {
        ctx.fillStyle = ink;
        ctx.fillText(char, 0, 0);
        line(paper, 0.7)(char);
      });
    }
    each(0, line(ink, 6.5));
    each(0, line(paper, 4.5));
    each(0, (char) => {
      ctx.fillStyle = ink;
      ctx.fillText(char, 0, 0);
    });
    ctx.restore();
  }
}
