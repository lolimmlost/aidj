/**
 * Band split for visualizers: five bands (sub, kick, snare, vocal, hats), each with a level, an
 * envelope that jumps to 1 on a hit and falls away, and the hit itself.
 *
 * Works on the raw waveform, not the analyser's spectrum: the player's AnalyserNode smooths its
 * spectrum (smoothingTimeConstant 0.8), which blurs the attack of a kick or a snare. The waveform
 * isn't smoothed, so this runs its own windowed FFT on it each frame (2048 points, well under a
 * millisecond).
 *
 * A hit = the band's loudness jumps clearly above how much it usually jumps (an adaptive threshold
 * over the last second), while the band is actually loud, and not too soon after the last hit.
 * Levels are auto-gained per band, so a quiet hat line still moves its shape.
 *
 * Drums spill across bands, so these rules keep each shape to its own part:
 * - sub and vocal hits must hold (150 / 90 ms) within 6 dB of their peak: a kick's low tail and a
 *   snare's noise fall away faster;
 * - a kick needs a click above 1.5 kHz (an off-beat bass note in 60–130 Hz has none) unless its
 *   jump is huge, and its band must not lose to the snare's body (by each range's loudest bin);
 * - a hat doesn't count when the snare's body (180–400 Hz) jumps in the same frame;
 * - a snare needs body and crack (2–4 kHz) to jump together, or a hard crack alone (a clap): the
 *   body range alone is too busy in a mix. On a kick it needs a strong crack; with a hat in the same
 *   frame the crack must be louder than the 6–14 kHz top (open hats carry a lot of 2–4 kHz);
 * - a snare fires at most every 550 ms: a backbeat at any usual tempo, not the off-beat chatter.
 *   Measured on five library tracks: 0.55–1.05 snares/s with ~1 s gaps (was 2.5–3.5/s).
 */

export type BandId = 'sub' | 'kick' | 'snare' | 'vocal' | 'hats';

export interface BandState {
  id: BandId;
  /** Loudness, 0–1, auto-gained against this band's own recent range. */
  level: number;
  /** 1 at a hit, then falls away at the band's own pace. */
  env: number;
  /** True on the frame a hit lands. */
  onset: boolean;
  /** Hits so far (lets a shape alternate or step on each hit). */
  hits: number;
}

interface BandSpec {
  id: BandId;
  /** Frequency ranges in Hz; the band's energy is their sum. */
  ranges: [number, number][];
  /** Envelope fall time constant, seconds. */
  decay: number;
  /** Minimum time between hits, seconds. */
  refractory: number;
  /** How far above the usual jump a jump must be (in standard deviations). */
  k: number;
  /** A hit only counts once the band has held up this long (seconds); 0 = at once. */
  sustain?: number;
}

export const BAND_SPECS: BandSpec[] = [
  { id: 'sub', ranges: [[20, 60]], decay: 0.42, refractory: 0.22, k: 1.6, sustain: 0.15 },
  { id: 'kick', ranges: [[60, 130]], decay: 0.16, refractory: 0.11, k: 1.5 },
  // Snare = body + crack
  { id: 'snare', ranges: [[180, 400], [2000, 4000]], decay: 0.18, refractory: 0.55, k: 2.6 },
  { id: 'vocal', ranges: [[400, 2500]], decay: 0.3, refractory: 0.2, k: 1.8, sustain: 0.09 },
  { id: 'hats', ranges: [[6000, 14000]], decay: 0.07, refractory: 0.06, k: 1.4 },
];

/** In-place radix-2 FFT (re/im arrays, length a power of two). */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

const HISTORY = 48; // ~0.8 s of frames at 60 fps
/**
 * A band must be at least this loud (dB of summed bin power; a full-scale sine is about +54) for a
 * hit. The sub and kick bands are only a few bins wide, so in a quiet stretch their noise alone
 * swings enough to look like hits.
 */
const MIN_DB = 5;

interface Track {
  spec: BandSpec;
  bins: [number, number][];
  prevDb: number;
  /** Per range: last dB and this frame's jump (the snare's body and crack are judged apart). */
  rangePrevDb: number[];
  /** Per range: the loudest single bin, dB (a tone shows here even in a wide range). */
  rangePeakDb: number[];
  rangeJump: number[];
  jump: number;
  db: number;
  level: number;
  candidate: boolean;
  /** Seconds a sustain band has held since its candidate hit; -1 = nothing pending. */
  pending: number;
  /** Loudest dB while pending: a swell holds near it, a drum tail falls away. */
  pendingPeak: number;
  floor: number;
  ceil: number;
  flux: Float32Array;
  fluxAt: number;
  fluxFilled: number;
  sinceHit: number;
  state: BandState;
}

export class BandTracker {
  private re = new Float32Array(0);
  private im = new Float32Array(0);
  private win = new Float32Array(0);
  private tracks: Track[] = [];
  private byId = {} as Record<BandId, Track>;
  /** 1.5–8 kHz: a kick's beater click shows here, a bass note doesn't. */
  private clickBins: [number, number] = [0, 0];
  private clickPrevDb = -90;
  private sampleRate = 0;
  readonly states: BandState[] = [];

  /** Feed one frame of waveform (length a power of two, e.g. the analyser's fftSize). */
  process(timeDomain: Float32Array, sampleRate: number, dt: number): BandState[] {
    const n = timeDomain.length;
    if (n !== this.re.length || sampleRate !== this.sampleRate) this.setup(n, sampleRate);
    const { re, im, win } = this;
    for (let i = 0; i < n; i++) {
      re[i] = timeDomain[i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    const step = Math.min(Math.max(dt, 1 / 240), 0.1);

    let clickPower = 0;
    for (let i = this.clickBins[0]; i <= this.clickBins[1]; i++) clickPower += re[i] * re[i] + im[i] * im[i];
    const clickDb = 10 * Math.log10(clickPower + 1e-9);
    const clickJump = Math.max(0, clickDb - this.clickPrevDb);
    this.clickPrevDb = clickDb;

    for (const t of this.tracks) {
      let power = 0;
      t.bins.forEach(([a, b], r) => {
        let p = 0;
        let peak = 0;
        for (let i = a; i <= b; i++) {
          const q = re[i] * re[i] + im[i] * im[i];
          p += q;
          if (q > peak) peak = q;
        }
        power += p;
        t.rangePeakDb[r] = 10 * Math.log10(peak + 1e-9);
        const rdb = 10 * Math.log10(p + 1e-9);
        t.rangeJump[r] = Math.max(0, rdb - t.rangePrevDb[r]);
        t.rangePrevDb[r] = rdb;
      });
      const db = 10 * Math.log10(power + 1e-9);

      // Auto-gain: a floor that rises slowly and drops fast, a ceiling that jumps up and sinks slowly.
      t.floor = db < t.floor ? db : t.floor + (db - t.floor) * Math.min(1, step * 0.15);
      t.ceil = db > t.ceil ? db : t.ceil + (db - t.ceil) * Math.min(1, step * 0.25);
      const span = Math.max(12, t.ceil - t.floor);
      t.level = Math.min(1, Math.max(0, (db - t.floor) / span));
      t.db = db;

      // Jump in loudness vs this band's usual jumps.
      const jump = Math.max(0, db - t.prevDb);
      t.prevDb = db;
      t.jump = jump;
      let mean = 0;
      let sq = 0;
      const m = t.fluxFilled;
      for (let i = 0; i < m; i++) mean += t.flux[i];
      mean = m ? mean / m : 0;
      for (let i = 0; i < m; i++) sq += (t.flux[i] - mean) ** 2;
      const sd = m ? Math.sqrt(sq / m) : 0;
      t.flux[t.fluxAt] = jump;
      t.fluxAt = (t.fluxAt + 1) % HISTORY;
      t.fluxFilled = Math.min(HISTORY, t.fluxFilled + 1);

      t.sinceHit += step;
      t.candidate =
        m >= 8 &&
        db > MIN_DB &&
        jump > 3 &&
        jump > mean + t.spec.k * Math.max(sd, 0.75) &&
        t.level > 0.35 &&
        t.sinceHit >= t.spec.refractory;
    }

    const snare = this.byId.snare;
    // Decide the kick first: the snare's rule looks at it.
    const kickT = this.byId.kick;
    const kickHit =
      kickT.candidate &&
      kickT.rangePeakDb[0] >= (snare.rangePeakDb[0] ?? -90) - 3 &&
      (clickJump > 0.5 || kickT.jump > 9);
    const hats = this.byId.hats;
    const kick = this.byId.kick;
    const snareBodyJump = snare.rangeJump[0] ?? 0;
    // Loudest bin per range, so ranges of different widths compare and a tone isn't averaged away:
    // during a kick the kick band peaks far above the snare's body, during a snare the other way round.
    const kickPeak = kick.rangePeakDb[0];
    const bodyPeak = snare.rangePeakDb[0];
    const crackPeak = snare.rangePeakDb[1];
    // How loud the 2–4 kHz crack is against the 6–14 kHz top: a snare's crack is strong, a hat's isn't.
    const crackOverTop = (snare.rangePrevDb[1] ?? -90) - hats.db;
    const hatHit = hats.candidate && snareBodyJump <= 6;

    for (const t of this.tracks) {
      let candidate = t.candidate;
      if (t.spec.id === 'hats') candidate &&= snareBodyJump <= 6;
      if (t.spec.id === 'kick') {
        // A kick clicks; an off-beat bass note in the same range doesn't (unless the jump is huge).
        candidate &&= kickPeak >= bodyPeak - 3 && (clickJump > 0.5 || t.jump > 9);
      }
      if (t.spec.id === 'snare') {
        const crackJump = snare.rangeJump[1] ?? 0;
        // Body and crack together (a snare), or a hard crack alone (a clap). 180–400 Hz on its own is
        // too busy in a mix (bass harmonics, chords) to count.
        const struck = snareBodyJump > 4 && crackJump > 4 && crackOverTop > -10 && bodyPeak >= kickPeak - 12;
        const clapped = crackJump > 8 && crackOverTop > -3 && crackPeak >= kickPeak - 30;
        candidate &&= struck || clapped;
        // A snare often lands on a kick (beats 2 and 4); then only a strong crack makes it a snare too.
        if (kickHit) candidate &&= crackJump > 9 && crackOverTop > -8;
        // An open hat carries plenty of 2–4 kHz: with a hat in the same frame, the crack must beat the top.
        if (hatHit) candidate &&= (struck && snareBodyJump > 6) || crackOverTop > 0;
      }

      let onset = false;
      const sustain = t.spec.sustain ?? 0;
      if (sustain > 0) {
        if (t.pending >= 0) {
          t.pending += step;
          t.pendingPeak = Math.max(t.pendingPeak, t.db);
          if (t.db < t.pendingPeak - 6) t.pending = -1; // fell away: a drum tail, not a swell
          else if (t.pending >= sustain) {
            onset = true;
            t.pending = -1;
          }
        } else if (candidate) {
          t.pending = 0;
          t.pendingPeak = t.db;
        }
      } else onset = candidate;

      const s = t.state;
      s.level = t.level;
      s.onset = onset;
      if (onset) {
        t.sinceHit = 0;
        s.env = 1;
        s.hits += 1;
      } else {
        s.env *= Math.exp(-step / t.spec.decay);
      }
    }
    return this.states;
  }

  reset(): void {
    this.sampleRate = 0;
    this.re = new Float32Array(0);
  }

  private setup(n: number, sampleRate: number) {
    this.re = new Float32Array(n);
    this.im = new Float32Array(n);
    this.win = new Float32Array(n);
    for (let i = 0; i < n; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    this.sampleRate = sampleRate;
    const hz = sampleRate / n;
    const old = new Map(this.states.map((s) => [s.id, s]));
    this.states.length = 0;
    this.tracks = BAND_SPECS.map((spec) => {
      const state = old.get(spec.id) ?? { id: spec.id, level: 0, env: 0, onset: false, hits: 0 };
      this.states.push(state);
      return {
        spec,
        bins: spec.ranges.map(([lo, hi]) => [Math.max(1, Math.round(lo / hz)), Math.min(n / 2 - 1, Math.max(Math.round(lo / hz), Math.round(hi / hz)))] as [number, number]),
        prevDb: -90,
        rangePrevDb: spec.ranges.map(() => -90),
        rangePeakDb: spec.ranges.map(() => -90),
        rangeJump: spec.ranges.map(() => 0),
        jump: 0,
        db: -90,
        level: 0,
        candidate: false,
        pending: -1,
        pendingPeak: -90,
        floor: -60,
        ceil: -30,
        flux: new Float32Array(HISTORY),
        fluxAt: 0,
        fluxFilled: 0,
        sinceHit: 1,
        state,
      };
    });
    this.byId = Object.fromEntries(this.tracks.map((t) => [t.spec.id, t])) as Record<BandId, Track>;
    this.clickBins = [Math.round(1500 / hz), Math.min(n / 2 - 1, Math.round(8000 / hz))];
    this.clickPrevDb = -90;
  }
}
