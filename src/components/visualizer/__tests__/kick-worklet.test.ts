import { describe, expect, it } from 'vitest';
import { BandTracker } from '../bands';
// The worklet module also runs in Node: registerProcessor is undefined here, KickDetector is exported
// @ts-expect-error plain JS served from public/
import { KickDetector } from '../../../../public/visualizer/kick-worklet.js';

const SR = 48000;
const N = 2048;
const DT = 1 / 60;

/** Kick-like hits (155→85 Hz sweep, where library kicks peak, 2 ms attack, a click) at `bpm` on a quiet noise bed. */
function kicks(bpm: number, secs: number, offbeatBass = false): Float32Array {
  const out = new Float32Array(Math.round(secs * SR));
  const period = 60 / bpm;
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const ph = t % period;
    const att = Math.min(1, ph / 0.002);
    const f = 85 + 70 * Math.exp(-ph * 40);
    let x = rnd() * 0.005;
    x += Math.sin(2 * Math.PI * f * ph) * Math.exp(-ph * 12) * att * 0.7;
    if (ph < 0.004) x += rnd() * 0.3 * (1 - ph / 0.004); // beater click
    if (offbeatBass) {
      const pb = (t + period / 2) % period;
      x += Math.sin(2 * Math.PI * 100 * pb) * Math.min(1, pb / 0.01) * Math.exp(-pb * 6) * 0.35;
    }
    out[i] = x;
  }
  return out;
}

function run(buf: Float32Array) {
  const d = new KickDetector(SR);
  const times: number[] = [];
  let last = { locked: false, bpm: 0 };
  for (let i = 0; i + 128 <= buf.length; i += 128) {
    d.process(buf.subarray(i, i + 128));
    const m = d.drain();
    times.push(...m.kicks);
    last = m;
  }
  return { times, ...last };
}

describe('kick worklet detector', () => {
  it('locks to 126 BPM and fires once per beat', () => {
    const { times, locked, bpm } = run(kicks(126, 20));
    expect(locked).toBe(true);
    expect(bpm).toBeGreaterThan(125);
    expect(bpm).toBeLessThan(127);
    const late = times.filter((t) => t > 10);
    // ~21 beats in the last 10 s
    expect(late.length).toBeGreaterThanOrEqual(19);
    expect(late.length).toBeLessThanOrEqual(22);
  });

  it('ignores an off-beat bassline in the kick band once locked', () => {
    const period = 60 / 124;
    const { times } = run(kicks(124, 20, true));
    const late = times.filter((t) => t > 10);
    const offBeat = late.filter((t) => {
      const ph = (t % period) / period;
      return ph > 0.25 && ph < 0.75;
    });
    expect(late.length).toBeGreaterThanOrEqual(18);
    expect(offBeat.length).toBeLessThanOrEqual(1);
  });
});

describe('BandTracker external kick', () => {
  const quiet = () => {
    const f = new Float32Array(N);
    for (let i = 0; i < N; i++) f[i] = Math.sin(i * 1.7) * 0.01;
    return f;
  };

  it('takes hits from outside while on, and only then', () => {
    const tr = new BandTracker();
    const kick = () => tr.states.find((s) => s.id === 'kick')!;
    for (let i = 0; i < 20; i++) tr.process(quiet(), SR, DT);
    tr.externalKick(); // off: ignored
    tr.process(quiet(), SR, DT);
    expect(kick().onset).toBe(false);
    tr.useExternalKick(true);
    tr.externalKick();
    tr.process(quiet(), SR, DT);
    expect(kick().onset).toBe(true);
    expect(kick().env).toBe(1);
    tr.process(quiet(), SR, DT);
    expect(kick().onset).toBe(false); // one hit per report
  });

  it('keeps the kick min gap and on/off', () => {
    const tr = new BandTracker({ bands: { kick: { minGap: 0.2 } } });
    const kick = () => tr.states.find((s) => s.id === 'kick')!;
    tr.useExternalKick(true);
    for (let i = 0; i < 20; i++) tr.process(quiet(), SR, DT);
    tr.externalKick();
    tr.process(quiet(), SR, DT);
    expect(kick().hits).toBe(1);
    tr.externalKick(); // 1 frame later: inside the gap
    tr.process(quiet(), SR, DT);
    expect(kick().hits).toBe(1);
    tr.configure({ bands: { kick: { enabled: false } } });
    for (let i = 0; i < 20; i++) tr.process(quiet(), SR, DT);
    tr.externalKick();
    tr.process(quiet(), SR, DT);
    expect(kick().hits).toBe(1);
  });
});
