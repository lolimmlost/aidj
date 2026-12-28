// Runs in Chrome: a transition between two made-up songs through the web Lab's own graph (src/lib/dj-lab/graph.ts).
import { createDeck, createMaster, placeTransition, scheduleIncoming, scheduleOutgoing } from '../../src/lib/dj-lab/graph';
import type { TransitionPlan } from '../../src/lib/dj-lab/plan';

/** A made-up song: kick, bass, two tones and hats, a little different left and right. LabMixTests.swift and main.swift make the same. */
function song(seconds: number, sr: number, bpm: number, key: number): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const n = Math.floor(seconds * sr), beat = 60 / bpm, l = new Float32Array(n), r = new Float32Array(n);
  const s16 = (x: number) => Math.max(-32768, Math.min(32767, Math.floor(x * 32768 + 0.5))) / 32768;
  for (let i = 0; i < n; i++) {
    const t = i / sr, since = t - Math.floor(t / beat) * beat, off = since - beat / 2;
    const noise = ((i * 1103515245 + 12345) % 2147483648) / 1073741824 - 1;
    const kick = 0.6 * Math.exp(-since * 18) * Math.sin(2 * Math.PI * 55 * since) + (since < 0.003 ? 0.2 * noise : 0);
    const bass = 0.22 * Math.sin((2 * Math.PI * key * t) / 4) * Math.min(1, since * 8);
    const hats = off >= 0 ? 0.12 * Math.exp(-off * 60) * noise : 0;
    l[i] = s16(kick + bass + hats + 0.14 * Math.sin(2 * Math.PI * key * t));
    r[i] = s16(kick + bass - hats * 0.6 + 0.14 * Math.sin(2 * Math.PI * key * 1.5 * t));
  }
  return [l, r];
}

interface Case { bpmA: number; bpmB: number; keyA: number; keyB: number; rateA: number; trimB: number; from: number; seconds: number; plan: TransitionPlan; dry?: boolean }

async function render(c: Case) {
  const sr = 48000, ctx = new OfflineAudioContext(2, Math.round(c.seconds * sr), sr);
  const buffer = (bpm: number, key: number) => {
    const b = ctx.createBuffer(2, 44100 * 20, 44100);
    song(20, 44100, bpm, key).forEach((x, i) => b.copyToChannel(x, i));
    return b;
  };
  const about = (bpm: number) => ({ bpm, bar0: 0, barLen: 240 / bpm }) as never;
  const dest = c.dry ? ctx.destination : createMaster(ctx).input;
  const a = createDeck(ctx, buffer(c.bpmA, c.keyA), dest, 0);
  a.src.playbackRate.value = c.rateA;
  a.src.start(0, c.from);
  // where A's entry bar is, on a whole sample: Chrome moves a start to one
  const tEntry = Math.round(((c.plan.entryA * (240 / c.bpmA) - c.from) / c.rateA) * sr) / sr;
  const placed = placeTransition(about(c.bpmA), about(c.bpmB), c.plan, tEntry, c.rateA, null);
  const b = createDeck(ctx, buffer(c.bpmB, c.keyB), dest, c.trimB);
  b.src.playbackRate.value = placed.bRate;
  scheduleIncoming(b, c.plan, tEntry, placed.barSecB);
  b.src.start(placed.bWhen, placed.bOffset);
  scheduleOutgoing(a, c.plan, tEntry, placed.barSec);
  const out = await ctx.startRendering();
  const bytes = (x: Float32Array) => { let s = ''; const u = new Uint8Array(x.buffer, x.byteOffset, x.byteLength); for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
  return { placed, left: bytes(out.getChannelData(0)), right: bytes(out.getChannelData(1)) };
}
(window as unknown as { render: typeof render }).render = render;
