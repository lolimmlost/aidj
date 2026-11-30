// Kick detector on the raw samples (AudioWorklet in the page, plain class in Node for scoring).
//
// Why not the FFT tracker: its 2048-point snapshots give ~23 Hz bins and 1/60 s timing, so the kick
// and the bass share the same two or three bins and the tempo lock can't tell 132 from 133.3 BPM.
// Here every sample goes through filters, onset times are sample-exact, and the kick's own
// frequencies are learned per track:
//   - 70–160 Hz split into four bands (70–90, 90–110, 110–130, 130–160); the sub and bass below are left out.
//   - An onset strength = weighted rise of those bands' envelopes over 10 ms. Weights start equal and
//     learn: bands that rise on confirmed kicks gain, bands that rise between beats (a bassline) lose.
//   - A click band (1.5 kHz up): unlocked, a kick must click (a bass note doesn't).
//   - Tempo lock from sample-exact kick times: period = span of the run / whole beats in it.
//     Locked: a softer hit on the beat counts, nothing between beats does; a wrong-phase lock lets go.
// Narrow filters are slow (±8 Hz at 55 Hz takes ~60 ms to respond), so the pin is a weighting of
// moderate bands, not a needle.

// Where kicks live: measured on library tracks (beat vs half-beat spectra), kicks peak at 82–100 Hz
// (Sensational, Feel it in My) or 117–135 Hz (Here With Me Now). Below ~70 Hz the sub and bass hold
// through the whole beat, so that range only adds noise.
const LOW_BANDS = [
  [70, 90],
  [90, 110],
  [110, 130],
  [130, 160],
];

/** RBJ biquad coefficients. */
function biquad(type, f0, q, sr) {
  const w = (2 * Math.PI * f0) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const alpha = sw / (2 * q);
  let b0, b1, b2;
  if (type === 'lp') {
    b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
  } else if (type === 'hp') {
    b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
  } else {
    // band-pass, 0 dB peak
    b0 = alpha; b1 = 0; b2 = -alpha;
  }
  const a0 = 1 + alpha;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: (-2 * cw) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
}
function run(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y;
  return y;
}

export class KickDetector {
  constructor(sr, params = {}) {
    this.sr = sr;
    // Gates, calibrated on library tracks against the Transition Lab's beat grid
    // sensitivity (0.25–2, 1 = as tuned): divides the strength/z thresholds, sqrt of it eases the loudness gate.
    // useLock false: no beat grid gating (every clear hit counts, off-beat ones too; no soft on-beat hits).
    this.p = { clearStrength: 2.5, clearZ: 1.6, click: 1, clickOrStrength: 4, loud: 0.25, softStrength: 1.2, softZ: 0.6, unlockedBoost: 1.5, unlockedGap: 0.25, sensitivity: 1, useLock: true, ...params };
    this.n = 0; // samples seen
    // Each low band: HP + LP (2nd order each) → envelope
    this.bands = LOW_BANDS.map(([lo, hi]) => ({ hp: biquad('hp', lo, 0.707, sr), lp: biquad('lp', hi, 0.707, sr), env: 0, hist: new Float32Array(16) }));
    this.clickHp = biquad('hp', 1500, 0.707, sr);
    this.clickHp2 = biquad('hp', 1500, 0.707, sr);
    this.clickEnv = 0;
    this.clickHist = new Float32Array(16);
    this.subLp = biquad('lp', 45, 0.707, sr);
    this.subLp2 = biquad('lp', 45, 0.707, sr);
    this.subEnv = 0;
    // envelope: attack 1.5 ms, release 40 ms
    this.att = Math.exp(-1 / (0.0015 * sr));
    this.rel = Math.exp(-1 / (0.04 * sr));
    this.subRel = Math.exp(-1 / (0.25 * sr));
    this.hop = Math.round(sr / 750); // ~1.33 ms
    this.hopAt = 0;
    this.histAt = 0;
    this.weights = LOW_BANDS.map(() => 1);
    this.onBeatRise = LOW_BANDS.map(() => 0.5);
    this.offRise = LOW_BANDS.map(() => 0.5);
    // onset strength history for the adaptive threshold (~1.5 s of hops)
    this.odfHist = new Float32Array(1125);
    this.odfAt = 0;
    this.odfFilled = 0;
    this.prev = [0, 0, 0]; // last three onset strengths (peak = middle one)
    this.prevRises = [null, null, null];
    this.prevClick = [0, 0, 0];
    this.lastHit = -1;
    this.level = 0;
    this.levelMax = 1e-6;
    this.beat = { times: [], period: 0.5, ref: 0, lastHit: -1e9, lastOnBeat: -1e9, locked: false, conf: 0 };
    // Beat tracking: the last ~8 s of onset strength, autocorrelated every 0.5 s (tempo), then a comb
    // over the last 8 beats (phase). Sample-exact, and robust to extra hits between beats.
    this.hopSec = this.hop / this.sr;
    this.obuf = new Float32Array(Math.round(8 / this.hopSec));
    this.obufAt = 0;
    this.obufFilled = 0;
    this.sinceTempo = 0;
    this.job = null;
    this.switchVotes = 0;
    this.events = []; // kick times (s) since the last drain
  }

  /** Feed mono samples. */
  process(buf) {
    const { bands, att, rel } = this;
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      for (const b of bands) {
        const y = Math.abs(run(b.lp, run(b.hp, x)));
        b.env = y > b.env ? att * b.env + (1 - att) * y : rel * b.env + (1 - rel) * y;
      }
      const c = Math.abs(run(this.clickHp2, run(this.clickHp, x)));
      this.clickEnv = c > this.clickEnv ? att * this.clickEnv + (1 - att) * c : rel * this.clickEnv + (1 - rel) * c;
      const s = Math.abs(run(this.subLp2, run(this.subLp, x)));
      this.subEnv = s > this.subEnv ? att * this.subEnv + (1 - att) * s : this.subRel * this.subEnv + (1 - this.subRel) * s;
      this.n++;
      if (++this.hopAt >= this.hop) {
        this.hopAt = 0;
        this.step();
      }
    }
  }

  step() {
    const now = this.n / this.sr;
    const db = (v) => 20 * Math.log10(v + 1e-7);
    // rise of each band over ~10 ms (8 hops back in a 16-hop ring)
    const back = (this.histAt + 16 - 8) % 16;
    const rises = this.bands.map((b) => {
      const r = Math.max(0, db(b.env) - db(b.hist[back]));
      b.hist[this.histAt] = b.env;
      return r;
    });
    const clickRise = Math.max(0, db(this.clickEnv) - db(this.clickHist[back]));
    this.clickHist[this.histAt] = this.clickEnv;
    this.histAt = (this.histAt + 1) % 16;

    const wsum = this.weights.reduce((p, q) => p + q, 0);
    const odf = rises.reduce((p, r, i) => p + r * this.weights[i], 0) / wsum;
    let lowEnv = 0;
    for (let i = 0; i < this.bands.length; i++) lowEnv += this.bands[i].env * this.weights[i];
    lowEnv /= wsum;
    this.levelMax = Math.max(lowEnv, this.levelMax * 0.99995);
    this.level = Math.min(1, lowEnv / this.levelMax);

    this.obuf[this.obufAt] = odf;
    this.obufAt = (this.obufAt + 1) % this.obuf.length;
    this.obufFilled = Math.min(this.obuf.length, this.obufFilled + 1);
    // Tempo: every 0.5 s start an autocorrelation job (5 s of history first: with less it often picks a
    // wrong peak), then work a few lags per hop so no single audio block does all of it.
    if (++this.sinceTempo >= Math.round(0.5 / this.hopSec) && !this.job && this.obufFilled >= Math.round(5 / this.hopSec)) {
      this.sinceTempo = 0;
      this.startTempoJob(now);
    }
    if (this.job) this.workTempoJob(4);

    // peak-pick one hop late: the middle of the last three
    this.prev.shift(); this.prev.push(odf);
    this.prevRises.shift(); this.prevRises.push(rises);
    this.prevClick.shift(); this.prevClick.push(clickRise);
    const [a, m, b] = this.prev;
    let mean = 0, sq = 0;
    const k = this.odfFilled;
    for (let i = 0; i < k; i++) mean += this.odfHist[i];
    mean = k ? mean / k : 0;
    for (let i = 0; i < k; i++) sq += (this.odfHist[i] - mean) ** 2;
    const sd = k ? Math.sqrt(sq / k) : 0;
    this.odfHist[this.odfAt] = odf;
    this.odfAt = (this.odfAt + 1) % this.odfHist.length;
    this.odfFilled = Math.min(this.odfHist.length, this.odfFilled + 1);
    if (!(m > a && m >= b) || k < 300) return;
    const t = now - this.hop / this.sr;
    if (t - this.lastHit < 0.08) return;
    const z = (m - mean) / Math.max(sd, 0.3);
    const click = Math.max(...this.prevClick);
    const loud = this.level;
    this.decide(t, m, z, click, loud, this.prevRises[1]);
  }

  /** Snapshot the onset history (mean removed) and queue the lags to autocorrelate. */
  startTempoJob(now) {
    const o = this.obuf;
    const N = this.obufFilled;
    const start = (this.obufAt - N + o.length) % o.length;
    const x = new Float32Array(N);
    let mean = 0;
    for (let i = 0; i < N; i++) mean += (x[i] = o[(start + i) % o.length]);
    mean /= N;
    for (let i = 0; i < N; i++) x[i] -= mean;
    const lo = Math.floor(0.36 / this.hopSec);
    const hi = Math.ceil(0.68 / this.hopSec);
    // lags lo-1 … 2·(hi+1): each tempo is scored with its double (a true beat also lines up 2 beats on)
    this.job = { now, x, mean, lo, hi, next: lo - 1, last: 2 * (hi + 1), ac: new Float32Array(2 * (hi + 1) + 1) };
  }

  workTempoJob(lags) {
    const j = this.job;
    const { x } = j;
    const N = x.length;
    for (let n = 0; n < lags && j.next <= j.last; n++, j.next++) {
      const L = j.next;
      let s = 0;
      for (let i = 0; i + L < N; i++) s += x[i] * x[i + L];
      j.ac[L] = s / (N - L);
    }
    if (j.next > j.last) {
      this.job = null;
      this.finishTempo(j);
    }
  }

  /** Pick the period (with hysteresis), its confidence, and the phase. Sets beat.locked / period / ref. */
  finishTempo(j) {
    const B = this.beat;
    const { ac, lo, hi, x, mean, now } = j;
    // mild preference for 100–150 BPM so the octave lands where dance music lives
    const prior = (L) => Math.exp(-0.5 * (Math.log2(60 / (L * this.hopSec) / 124) / 0.6) ** 2);
    const score = (L) => (ac[L] + 0.5 * ac[2 * L]) * prior(L);
    let best = -Infinity;
    let bl = lo;
    let sum = 0;
    for (let L = lo; L <= hi; L++) {
      sum += Math.max(0, ac[L]);
      const sc = score(L);
      if (sc > best) {
        best = sc;
        bl = L;
      }
    }
    // Hysteresis: once locked, keep the current tempo unless another is clearly better twice in a row
    if (B.locked) {
      let lc = Math.round(B.period / this.hopSec);
      if (lc >= lo && lc <= hi) {
        for (const d of [-1, 1]) if (lc + d >= lo && lc + d <= hi && score(lc + d) > score(lc)) lc += d;
        if (score(lc) >= best * 0.87) {
          this.switchVotes = 0;
          bl = lc;
        } else if ((this.switchVotes = this.switchVotes + 1) < 2) {
          bl = lc;
        } else this.switchVotes = 0;
      }
    }
    const y0 = ac[bl - 1], y1 = ac[bl], y2 = ac[bl + 1];
    const frac = y0 - 2 * y1 + y2 !== 0 ? (y0 - y2) / (2 * (y0 - 2 * y1 + y2)) : 0;
    const P = (bl + Math.max(-0.5, Math.min(0.5, frac))) * this.hopSec;
    const conf = y1 / (sum / (hi - lo + 1) + 1e-9);
    // phase: where a comb of 8 beats, ending at the snapshot, sums the most onset strength
    const N = x.length;
    const Ph = Math.round(P / this.hopSec);
    let bestPh = 0;
    let bestS = -Infinity;
    for (let ph = 0; ph < Ph; ph++) {
      let s = 0;
      for (let k = 0; k < 8; k++) {
        const i = N - 1 - ph - Math.round((k * P) / this.hopSec);
        if (i < 0) break;
        s += x[i] + mean;
      }
      if (s > bestS) {
        bestS = s;
        bestPh = ph;
      }
    }
    B.conf = conf;
    B.locked = conf > 1.6;
    B.period = P;
    B.ref = now - bestPh * this.hopSec;
  }

  /** Change sensitivity / useLock (or any threshold) while running. */
  configure(params) {
    const sens = params.sensitivity;
    this.p = { ...this.p, ...params, sensitivity: Number.isFinite(sens) ? Math.min(2, Math.max(0.25, sens)) : this.p.sensitivity };
  }

  decide(t, strength, z, click, loud, rises) {
    const B = this.beat;
    const P = this.p;
    const s = P.sensitivity;
    let onBeat = false;
    if (!P.useLock) {
      // free mode: judge each hit on its own
      const hit = strength > (P.clearStrength / s) && z > (P.clearZ / s) && loud > P.loud / Math.sqrt(s) && (click > P.click / s || strength > P.clickOrStrength / s);
      if (hit) {
        this.lastHit = t;
        this.events.push(t);
      }
      return;
    }
    if (B.locked) {
      const k = Math.round((t - B.ref) / B.period);
      onBeat = Math.abs(t - (B.ref + k * B.period)) < 0.035;
    }
    // Before the beat is found, only plain kicks count (the first seconds were noisy)
    const unlockedBoost = B.locked ? 1 : P.unlockedBoost;
    const clear =
      strength > (P.clearStrength * unlockedBoost) / s &&
      z > (P.clearZ * unlockedBoost) / s &&
      loud > P.loud / Math.sqrt(s) &&
      (click > P.click / s || strength > P.clickOrStrength / s);
    const strict = clear && (!B.locked || onBeat);
    const soft = B.locked && onBeat && strength > P.softStrength / s && z > P.softZ / s;
    const hit = strict || soft;
    // learn the pin: on-beat kicks vs low-end rises between beats
    const learnRate = 0.05;
    if (hit && (onBeat || !B.locked)) {
      for (let i = 0; i < rises.length; i++) this.onBeatRise[i] += (rises[i] - this.onBeatRise[i]) * learnRate;
    } else if (B.locked && !onBeat && z > 1.5) {
      for (let i = 0; i < rises.length; i++) this.offRise[i] += (rises[i] - this.offRise[i]) * learnRate;
    }
    for (let i = 0; i < rises.length; i++) this.weights[i] = Math.max(0.15, this.onBeatRise[i] - 0.6 * this.offRise[i]);
    if (!hit) return;
    // Before the lock, nothing faster than 240 BPM: the warm-up otherwise fires on every bass note
    if (!B.locked && t - this.lastHit < P.unlockedGap) return;
    this.lastHit = t;
    this.events.push(t);
  }

  noteKick(t, onBeat) {
    const B = this.beat;
    B.times.push(t);
    if (B.times.length > 17) B.times.shift();
    B.lastHit = t;
    if (onBeat || !B.locked) B.lastOnBeat = t;
    if (B.locked && onBeat) B.ref = t;
    const gaps = [];
    for (let i = 1; i < B.times.length; i++) {
      let g = B.times[i] - B.times[i - 1];
      if (g <= 0.05) continue;
      while (g < 0.3) g *= 2;
      while (g > 0.75) g /= 2;
      gaps.push(g);
    }
    if (gaps.length < 8) return;
    const sorted = [...gaps].sort((x, y) => x - y);
    const p0 = sorted[sorted.length >> 1];
    const agree = gaps.slice(-8).filter((g) => Math.abs(g - p0) < p0 * 0.05).length;
    if (agree < 6) return;
    // sample-exact times: the run's span over its whole beats beats any single gap
    const span = t - B.times[0];
    const beats = Math.round(span / p0);
    const p = beats >= 4 ? span / beats : p0;
    if (!B.locked) {
      B.ref = t;
      B.lastOnBeat = t;
    }
    B.locked = true;
    B.period = p;
  }

  /** Kick times since the last call, plus state for the page. */
  drain() {
    const ev = this.events;
    this.events = [];
    return { kicks: ev, level: this.level, sub: this.subEnv, locked: this.beat.locked, bpm: this.beat.locked ? 60 / this.beat.period : 0, weights: this.weights.slice() };
  }
}

if (typeof registerProcessor === 'function') {
  // eslint-disable-next-line no-undef
  registerProcessor(
    'kick-detector',
    class extends AudioWorkletProcessor {
      constructor() {
        super();
        // eslint-disable-next-line no-undef
        this.det = new KickDetector(sampleRate);
        this.blocks = 0;
        this.port.onmessage = (e) => {
          if (e.data && e.data.type === 'tune') this.det.configure(e.data);
        };
      }
      process(inputs) {
        const ch = inputs[0];
        if (ch && ch.length) {
          const mono = ch.length > 1 ? ch[0].map((v, i) => (v + ch[1][i]) / 2) : ch[0];
          this.det.process(mono);
        }
        // every ~10 ms when a kick landed, else every ~100 ms (level / lock / BPM for a readout)
        if (++this.blocks >= 4 && (this.det.events.length || this.blocks >= 40)) {
          this.blocks = 0;
          // eslint-disable-next-line no-undef
          this.port.postMessage({ ...this.det.drain(), now: currentTime });
        }
        return true;
      }
    },
  );
}
