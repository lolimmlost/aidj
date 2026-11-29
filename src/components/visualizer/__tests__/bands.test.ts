import { describe, expect, it } from 'vitest';
import { BandTracker, fft, type BandId } from '../bands';

const SR = 48000;
const N = 2048;
const DT = 1 / 60;

/**
 * One analyser frame (N samples): a quiet noise bed (music never sits at digital silence), plus a
 * sine at `hz` or bright hiss.
 */
function frame(kind: { hz: number } | 'silence' | 'hiss', amp: number, t0: number): Float32Array {
  const out = new Float32Array(N);
  let seed = (Math.floor(t0 * 100000) % 2147483646) + 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  let prev = 0;
  for (let i = 0; i < N; i++) {
    const bed = rnd() * 0.01;
    if (kind === 'silence') out[i] = bed;
    else if (kind === 'hiss') {
      const x = rnd();
      out[i] = bed + (x - prev) * amp * 0.5; // first difference: tilts noise to the top end
      prev = x;
    } else out[i] = bed + Math.sin(2 * Math.PI * kind.hz * (t0 + i / SR)) * amp;
  }
  return out;
}

/** 40 quiet frames, then the burst for 15 frames (sub / vocal hits must hold 150 / 90 ms). */
function hitsFor(kind: { hz: number } | 'hiss', amp = 0.5): BandId[] {
  const tracker = new BandTracker();
  let t = 0;
  for (let i = 0; i < 40; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
  const hit = new Set<BandId>();
  for (let i = 0; i < 15; i++, t += DT) for (const s of tracker.process(frame(kind, amp, t), SR, DT)) if (s.onset) hit.add(s.id);
  return [...hit].sort();
}

describe('fft', () => {
  it('puts a pure tone in its bin', () => {
    const n = 256;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 8 * i) / n);
    fft(re, im);
    const mag = Array.from(re, (r, i) => Math.hypot(r, im[i]));
    expect(mag.indexOf(Math.max(...mag.slice(0, n / 2)))).toBe(8);
  });
});

describe('BandTracker', () => {
  // At 2048 points a bin is ~23 Hz, so low tones spill into the next low band (a real kick has sub
  // energy too). What matters: the right band fires and the upper bands stay still.
  it('a sub tone hits sub, nothing above the kick', () => {
    const hits = hitsFor({ hz: 42 });
    expect(hits).toContain('sub');
    expect(hits.filter((b) => b !== 'sub' && b !== 'kick')).toEqual([]);
  });

  it('a kick-range tone hits kick, nothing above it', () => {
    const hits = hitsFor({ hz: 95 });
    expect(hits).toContain('kick');
    expect(hits.filter((b) => b !== 'sub' && b !== 'kick')).toEqual([]);
  });

  it('a quiet noise bed alone never hits', () => {
    const tracker = new BandTracker();
    let t = 0;
    let hits = 0;
    for (let i = 0; i < 300; i++, t += DT) for (const s of tracker.process(frame('silence', 0, t), SR, DT)) if (s.onset) hits += 1;
    expect(hits).toBe(0);
  });

  it('a 3 kHz crack hits snare only', () => {
    expect(hitsFor({ hz: 3000 })).toEqual(['snare']);
  });

  it('a 1 kHz tone hits vocal only', () => {
    expect(hitsFor({ hz: 1000 })).toEqual(['vocal']);
  });

  it('bright hiss hits hats', () => {
    expect(hitsFor('hiss', 0.6)).toContain('hats');
  });

  it('a steady tone hits once, then holds level without re-triggering', () => {
    const tracker = new BandTracker();
    let t = 0;
    for (let i = 0; i < 40; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
    let hits = 0;
    let level = 0;
    for (let i = 0; i < 60; i++, t += DT) {
      const kick = tracker.process(frame({ hz: 95 }, 0.5, t), SR, DT).find((s) => s.id === 'kick')!;
      if (kick.onset) hits += 1;
      level = kick.level;
    }
    expect(hits).toBe(1);
    expect(level).toBeGreaterThan(0.5);
  });

  it('the envelope falls away after a hit', () => {
    const tracker = new BandTracker();
    let t = 0;
    for (let i = 0; i < 40; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
    tracker.process(frame({ hz: 95 }, 0.5, t), SR, DT);
    const kickAt = () => tracker.states.find((s) => s.id === 'kick')!.env;
    expect(kickAt()).toBe(1);
    for (let i = 0; i < 20; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
    expect(kickAt()).toBeLessThan(0.2);
  });

  it('repeated kicks at 128 BPM each land as a hit', () => {
    const tracker = new BandTracker();
    let t = 0;
    for (let i = 0; i < 40; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
    const beat = 60 / 128;
    let hits = 0;
    for (let i = 0; i < 8 * 28; i++, t += DT) {
      const inBeat = t % beat < 0.09;
      const kick = tracker.process(inBeat ? frame({ hz: 70 }, 0.6, t) : frame('silence', 0, t), SR, DT).find((s) => s.id === 'kick')!;
      if (kick.onset) hits += 1;
    }
    expect(hits).toBeGreaterThanOrEqual(7);
  });

  describe('drum patterns (continuous audio, 128 BPM, 4 bars)', () => {
    const beat = 60 / 128;
    const LEN = Math.floor(SR * beat * 16);
    let seed = 99;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

    /** Mix events into a buffer: kick (110→48 Hz sweep), snare (noise + 190 Hz body), hat (bright tick). */
    function pattern(parts: ('kick' | 'snare' | 'hat')[]): Float32Array {
      const out = new Float32Array(LEN);
      for (let i = 0; i < LEN; i++) out[i] = rnd() * 0.004;
      const at = (t0: number, len: number, f: (t: number) => number) => {
        const s0 = Math.floor(t0 * SR);
        for (let k = 0; k < len * SR && s0 + k < LEN; k++) out[s0 + k] += f(k / SR);
      };
      for (let b = 0; b < 16; b++) {
        if (parts.includes('kick')) {
          let ph = 0;
          // 2 ms attack, like a real kick (an instant start clicks across the whole spectrum)
          at(b * beat, 0.25, (t) => ((ph += (2 * Math.PI * (48 + 62 * Math.exp(-t * 25))) / SR), 0.75 * Math.min(1, t / 0.002) * Math.sin(ph) * Math.exp(-t * 9)));
        }
        if (parts.includes('snare') && b % 2 === 1) {
          // Noise rung through a ~3 kHz resonator (the wires' crack) plus a 190 Hz body
          const w = (2 * Math.PI * 3000) / SR;
          const rr = 0.97;
          let y1 = 0;
          let y2 = 0;
          at(b * beat, 0.18, (t) => {
            const y = rnd() * 0.06 + 2 * rr * Math.cos(w) * y1 - rr * rr * y2;
            y2 = y1;
            y1 = y;
            return (0.35 * y + 0.3 * Math.sin(2 * Math.PI * 190 * t)) * Math.exp(-t * 22);
          });
        }
        if (parts.includes('hat')) {
          let p1 = 0;
          let p2 = 0;
          at((b + 0.5) * beat, 0.04, (t) => {
            const x = rnd();
            const d = x - p1;
            const dd = d - p2;
            p1 = x;
            p2 = d;
            return 0.22 * dd * Math.exp(-t * 90);
          });
        }
      }
      return out;
    }

    /** Run a buffer through the tracker at 60 fps, a 2048 window ending at each frame; count hits. */
    function count(signal: Float32Array): Record<BandId, number> {
      const tracker = new BandTracker();
      const hits: Record<BandId, number> = { sub: 0, kick: 0, snare: 0, vocal: 0, hats: 0 };
      const win = new Float32Array(N);
      for (let t = 0; t < signal.length / SR; t += DT) {
        const end = Math.floor(t * SR);
        for (let i = 0; i < N; i++) win[i] = signal[end - N + i] ?? 0;
        for (const s of tracker.process(win, SR, DT)) if (s.onset) hits[s.id] += 1;
      }
      return hits;
    }

    it('kicks hit kick on (nearly) every beat, without sub hits', () => {
      const h = count(pattern(['kick']));
      expect(h.kick).toBeGreaterThanOrEqual(14);
      expect(h.sub).toBeLessThanOrEqual(1);
    });

    it('snares hit snare, without vocal or hat hits', () => {
      const h = count(pattern(['snare']));
      expect(h.snare).toBeGreaterThanOrEqual(7);
      expect(h.vocal).toBeLessThanOrEqual(1);
      expect(h.hats).toBeLessThanOrEqual(1);
    });

    it('hats hit hats, without snare hits', () => {
      const h = count(pattern(['hat']));
      expect(h.hats).toBeGreaterThanOrEqual(12);
      expect(h.snare).toBeLessThanOrEqual(1);
    });

    it('the full kit keeps each part to its own band', () => {
      const h = count(pattern(['kick', 'snare', 'hat']));
      expect(h.kick).toBeGreaterThanOrEqual(12);
      expect(h.snare).toBeGreaterThanOrEqual(6);
      expect(h.snare).toBeLessThanOrEqual(10);
      expect(h.hats).toBeGreaterThanOrEqual(10);
      expect(h.hats).toBeLessThanOrEqual(18);
      expect(h.sub).toBeLessThanOrEqual(1);
      expect(h.vocal).toBeLessThanOrEqual(2);
    });

    it('once locked to the tempo, a syncopated bassline in the kick band stays off the kick', () => {
      // 16 bars: a kick (with a beater click) on every beat, plus a plucked 75 Hz bass note on the
      // "and-a" of each beat (0.75), the off-beat pattern that drove the kick shape in Feel it in My's drop.
      const bars = 16;
      const len = Math.floor(SR * beat * 4 * bars);
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) out[i] = rnd() * 0.004;
      const at = (t0: number, dur: number, f: (t: number) => number) => {
        const s0 = Math.floor(t0 * SR);
        for (let k = 0; k < dur * SR && s0 + k < len; k++) out[s0 + k] += f(k / SR);
      };
      for (let b = 0; b < bars * 4; b++) {
        let ph = 0;
        let prev = 0;
        at(b * beat, 0.25, (t) => {
          ph += (2 * Math.PI * (48 + 62 * Math.exp(-t * 25))) / SR;
          const x = rnd();
          const click = (x - prev) * 0.25 * Math.exp(-t * 400); // ~3 ms beater click
          prev = x;
          return 0.75 * Math.min(1, t / 0.002) * Math.sin(ph) * Math.exp(-t * 9) + click;
        });
        // Sidechained under the kick, as in a house mix: the kick leads the 60–130 Hz band
        at((b + 0.75) * beat, 0.12, (t) => 0.2 * Math.min(1, t / 0.005) * Math.sin(2 * Math.PI * 75 * t) * Math.exp(-t * 18));
      }
      const tracker = new BandTracker();
      const win = new Float32Array(N);
      let onBeat = 0;
      let offBeat = 0;
      for (let t = 0; t < len / SR; t += DT) {
        const end = Math.floor(t * SR);
        for (let i = 0; i < N; i++) win[i] = out[end - N + i] ?? 0;
        const kick = tracker.process(win, SR, DT).find((x) => x.id === 'kick')!;
        if (!kick.onset || t < beat * 16) continue; // judge after the first 4 bars (time to lock)
        const ph = (t % beat) / beat;
        if (ph < 0.25 || ph > 0.9) onBeat += 1;
        else offBeat += 1;
      }
      expect(onBeat).toBeGreaterThanOrEqual(40); // of 48 beats
      expect(offBeat).toBeLessThanOrEqual(3);
    });
  });

  describe('tuning', () => {
    /** 40 quiet frames, then a burst; did the band hit? */
    const hitWith = (tracker: BandTracker, kind: { hz: number } | 'hiss', amp: number, id: BandId) => {
      let t = 0;
      for (let i = 0; i < 40; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
      let hit = false;
      for (let i = 0; i < 15; i++, t += DT) for (const st of tracker.process(frame(kind, amp, t), SR, DT)) if (st.id === id && st.onset) hit = true;
      return hit;
    };

    it('defaults match the built-in specs', () => {
      const tune = new BandTracker().getTuning();
      expect(tune.master).toBe(1);
      expect(tune.bands.kick).toMatchObject({ enabled: true, sensitivity: 1, minGap: 0.08 });
      expect(tune.bands.snare.minGap).toBe(0.55);
    });

    it('more sensitivity catches a softer hit the default misses', () => {
      // A quiet 1 kHz entry: too small for the default vocal band (needs ~0.1), enough at 2× (~0.015)
      expect(hitWith(new BandTracker(), { hz: 1000 }, 0.04, 'vocal')).toBe(false);
      expect(hitWith(new BandTracker({ bands: { vocal: { sensitivity: 2 } } }), { hz: 1000 }, 0.04, 'vocal')).toBe(true);
    });

    it('less sensitivity drops a borderline hit', () => {
      expect(hitWith(new BandTracker(), { hz: 1000 }, 0.15, 'vocal')).toBe(true);
      expect(hitWith(new BandTracker({ master: 0.25 }), { hz: 1000 }, 0.15, 'vocal')).toBe(false);
    });

    it('a band that is off never hits, but still reports its level', () => {
      const tracker = new BandTracker();
      tracker.configure({ bands: { vocal: { enabled: false } } });
      expect(hitWith(tracker, { hz: 1000 }, 0.5, 'vocal')).toBe(false);
      expect(tracker.states.find((x) => x.id === 'vocal')!.level).toBeGreaterThan(0.5);
    });

    it('decay sets how fast the hit fades, live', () => {
      const run = (decay: number) => {
        const tracker = new BandTracker({ bands: { hats: { decay } } });
        hitWith(tracker, 'hiss', 0.6, 'hats');
        let t = 2;
        for (let i = 0; i < 6; i++, t += DT) tracker.process(frame('silence', 0, t), SR, DT);
        return tracker.states.find((x) => x.id === 'hats')!.env;
      };
      expect(run(0.4)).toBeGreaterThan(run(0.05) + 0.3);
    });
  });
});

