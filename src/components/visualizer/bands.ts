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
 *   jump is huge, must reach the top of its band's range (it's the loudest thing there in a mix), and
 *   its band must not lose to the snare's body (by each range's loudest bin). Once the kicks settle
 *   into a steady pulse the kick locks to that tempo: on the beat a softer hit counts, between beats
 *   nothing does (a syncopated bassline would drive it), and a lock on the wrong phase lets go;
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
  { id: 'kick', ranges: [[60, 130]], decay: 0.16, refractory: 0.08, k: 1.5 },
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

/**
 * What a listener can tune, per band and overall. Sensitivity multiplies (overall × band, 0.25–2,
 * 1 = as tuned on library tracks): the jump a hit needs is divided by it, and the loudness gate by
 * its square root (so it moves gently). Decay and min gap are seconds. A band that's off still
 * reports its level, it just never hits.
 */
export interface BandTune {
  enabled: boolean;
  sensitivity: number;
  decay: number;
  minGap: number;
}
export interface Tuning {
  master: number;
  bands: Record<BandId, BandTune>;
}

/** A partial change: any of master, or any field of any band. */
export interface TuningPatch {
  master?: number;
  bands?: Partial<Record<BandId, Partial<BandTune>>>;
}

export function defaultTuning(): Tuning {
  return {
    master: 1,
    bands: Object.fromEntries(
      BAND_SPECS.map((b) => [b.id, { enabled: true, sensitivity: 1, decay: b.decay, minGap: b.refractory }]),
    ) as Record<BandId, BandTune>,
  };
}

const clampSens = (v: number) => Math.min(2, Math.max(0.25, Number.isFinite(v) ? v : 1));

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
  /** This frame's jump in standard deviations above the band's usual jumps. */
  z: number;
  /** Enough history, loud enough, and past the pause after the last hit. */
  ready: boolean;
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
  /** Seconds of audio fed so far (sum of frame steps). */
  private time = 0;
  /** The kick's pulse, once found (see decideKick). */
  private beat = { times: [] as number[], period: 0.5, ref: 0, lastHit: -1e9, lastOnBeat: -1e9, locked: false };
  private sampleRate = 0;
  /**
   * Kicks from the sample-level detector (public/visualizer/kick-worklet.js), when it runs. Its
   * filters and tempo lock catch kicks the 2048-point FFT can't separate from the bass; while it's
   * on, the FFT kick only reports its level (the scenes' bass).
   */
  private external = false;
  private externalPending = false;
  private tuning: Tuning = defaultTuning();
  readonly states: BandState[] = [];

  constructor(tuning?: TuningPatch) {
    if (tuning) this.configure(tuning);
  }

  /** Change the tuning while running; nothing resets. */
  configure(t: TuningPatch): void {
    const cur = this.tuning;
    const bands = { ...cur.bands };
    for (const id of Object.keys(t.bands ?? {}) as BandId[]) bands[id] = { ...bands[id], ...t.bands![id] };
    this.tuning = { master: clampSens(t.master ?? cur.master), bands };
  }

  /** Take kick hits from outside (true) or go back to the FFT's own kick (false). */
  useExternalKick(on: boolean): void {
    this.external = on;
    this.externalPending = false;
  }

  /** An external kick landed since the last frame (only counts while useExternalKick is on). */
  externalKick(): void {
    if (this.external) this.externalPending = true;
  }

  get externalKickOn(): boolean {
    return this.external;
  }

  getTuning(): Tuning {
    return structuredClone(this.tuning);
  }

  /** Effective sensitivity for a band (overall × band). */
  private sens(id: BandId): number {
    return clampSens(this.tuning.master * this.tuning.bands[id].sensitivity);
  }

  /** A loudness gate eased by sensitivity, never above 0.95. */
  private gate(level: number, id: BandId): number {
    return Math.min(0.95, level / Math.sqrt(this.sens(id)));
  }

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
      t.z = (jump - mean) / Math.max(sd, 0.75);
      const tune = this.tuning.bands[t.spec.id];
      const sens = this.sens(t.spec.id);
      t.ready = m >= 8 && db > MIN_DB && t.sinceHit >= tune.minGap;
      t.candidate = t.ready && jump > 3 / sens && t.z > t.spec.k / sens && t.level > this.gate(0.35, t.spec.id);
    }
    this.time += step;

    const snare = this.byId.snare;
    // Decide the kick first: the snare's rule looks at it.
    const kickT = this.byId.kick;
    let kickHit: boolean;
    if (this.external) {
      // the detector has its own gates and lock; the kick's on/off and min gap still apply
      kickHit = this.externalPending && kickT.sinceHit >= this.tuning.bands.kick.minGap;
      this.externalPending = false;
    } else kickHit = this.decideKick(kickT, snare, clickJump);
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
      if (t.spec.id === 'kick') candidate = kickHit;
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

      if (!this.tuning.bands[t.spec.id].enabled) candidate = false;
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
        s.env *= Math.exp(-step / Math.max(0.02, this.tuning.bands[t.spec.id].decay));
      }
    }
    return this.states;
  }

  /**
   * The kick, with a tempo lock. Unlocked: a jump that clicks above 1.5 kHz (an off-beat bass note in
   * the kick band has no click) unless it's huge, and the kick band must not lose to the snare's body.
   * Once recent kicks settle into a steady pulse, a hit on the expected beat counts at a lower
   * threshold with no click needed (soft or buried kicks), and a hit between beats needs more.
   * The lock lets go after 8 beats without a kick (a breakdown).
   */
  private decideKick(kick: Track, snare: Track, clickJump: number): boolean {
    const b = this.beat;
    const now = this.time;
    let onBeat = false;
    if (b.locked) {
      if (now - b.lastHit > 8 * b.period) b.locked = false;
      else {
        const k = Math.round((now - b.ref) / b.period);
        onBeat = k > 0 && Math.abs(now - (b.ref + k * b.period)) < 0.045;
      }
    }
    const peakOk = (slack: number) => kick.rangePeakDb[0] >= (snare.rangePeakDb[0] ?? -90) - slack;
    // Judge the kick by how loud it gets, not only by its jump: a bass note jumps from near silence
    // (the last kick has died away) while the kick lands on the bass's tail, so the bass can jump
    // further even though the kick is the loudest thing in the band.
    const clear =
      kick.ready &&
      kick.jump > 3 / this.sens('kick') &&
      kick.level > this.gate(0.75, 'kick') &&
      (kick.z > kick.spec.k / this.sens('kick') || kick.level > this.gate(0.85, 'kick')) &&
      peakOk(3) &&
      (clickJump > 0.5 || kick.jump > 9);
    // Locked on the wrong phase (the off-beat)? Clear kicks keep landing between beats while nothing
    // lands on them for 3 beats: let go, and count this one so the lock can find the real beat.
    if (b.locked && clear && !onBeat && now - b.lastOnBeat > 3 * b.period) {
      b.locked = false;
      b.times = [];
    }
    // Locked: only beats count (a syncopated bassline in the same band would otherwise drive the kick).
    const strict = clear && (!b.locked || onBeat);
    const soft = b.locked && onBeat && kick.ready && kick.jump > 1.5 / this.sens('kick') && kick.level > this.gate(0.6, 'kick') && peakOk(6);
    const hit = strict || soft;
    if (hit) this.noteKick(now, onBeat);
    return hit;
  }

  /** Track the kick's pulse: fold recent gaps into 0.3–0.75 s (80–200 BPM) and look for agreement. */
  private noteKick(now: number, onBeat: boolean) {
    const b = this.beat;
    b.times.push(now);
    if (b.times.length > 17) b.times.shift();
    b.lastHit = now;
    if (onBeat || !b.locked) b.lastOnBeat = now;
    if (b.locked && onBeat) b.ref = now; // follow small drifts in phase
    const gaps: number[] = [];
    for (let i = 1; i < b.times.length; i++) {
      let g = b.times[i] - b.times[i - 1];
      if (g <= 0.05) continue;
      while (g < 0.3) g *= 2;
      while (g > 0.75) g /= 2;
      gaps.push(g);
    }
    if (gaps.length < 8) return;
    const sorted = [...gaps].sort((x, y) => x - y);
    const p = sorted[sorted.length >> 1];
    const agree = gaps.slice(-8).filter((g) => Math.abs(g - p) < p * 0.06).length;
    if (agree >= 6) {
      if (!b.locked) {
        b.ref = now;
        b.lastOnBeat = now;
      }
      b.locked = true;
      b.period = p;
    }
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
        z: 0,
        ready: false,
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
