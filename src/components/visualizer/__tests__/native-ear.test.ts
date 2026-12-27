/**
 * The iPhone app's visualizers hear with a Swift port of this folder's detectors
 * (AIDJKit: KickDetector.swift, BandTracker.swift). Both sides play the same made-up songs and
 * have to find the same hits: mobile/ios/fixtures/drum-hits.json, checked here and in
 * SceneEarTests.swift.
 *
 * Changed bands.ts or kick-worklet.js on purpose? Write the file anew, then make the Swift agree:
 *   WRITE_DRUM_HITS=1 npx vitest run src/components/visualizer/__tests__/native-ear.test.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BandTracker, type BandId } from '../bands';
import { KickDetector } from '../../../../public/visualizer/kick-worklet.js';

// Not written out inside new URL(): Vite would turn that into an address of its own server.
const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const FILE = path('../../../../mobile/ios/fixtures/drum-hits.json');
const SR = 44100;
const N = 2048;
const FPS = 60;

interface Song {
  name: string;
  bpm: number;
  seconds: number;
  /** Where in a bar (in beats) each one plays. */
  kick: number[];
  snare: number[];
  hats: number[];
  bass: { at: number; hz: number }[];
  /** A held chord, 0–1. */
  pad: number;
}
interface Hits {
  bpm: number | null;
  /** Seconds. */
  kicks: number[];
  /** Frames of 1/60 s. */
  sub: number[];
  snare: number[];
  vocal: number[];
  hats: number[];
}

/** The song as samples. SceneEarTests.swift has the same lines: every number has to come out alike. */
export function play(song: Song): Float32Array {
  const beat = 60 / song.bpm;
  const out = new Float32Array(Math.floor(song.seconds * SR));
  const turn = 2 * Math.PI;
  let seed = 7;
  let last = 0;
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 16807) % 2147483647;
    const hiss = (seed / 2147483647) * 2 - 1;
    const sizzle = hiss - last; // the same noise without its low end
    last = hiss;
    const t = i / SR;
    const inBar = t % (4 * beat);
    /** Seconds since this instrument last started; before its first note of the bar, since the bar before. */
    const since = (at: number) => {
      const s = inBar - at * beat;
      return s >= 0 ? s : s + 4 * beat;
    };
    let v = 0.004 * hiss;
    for (const at of song.kick) {
      const s = since(at);
      if (s < 0.4) v += 0.8 * Math.exp(-s * 10) * Math.min(1, s / 0.002) * Math.sin(turn * (55 * s + 2.2 * (1 - Math.exp(-s * 30))));
      if (s < 0.004) v += 0.1 * hiss * (1 - s / 0.004);
    }
    for (const at of song.snare) {
      const s = since(at);
      if (s < 0.25) v += 0.34 * Math.exp(-s * 22) * Math.min(1, s / 0.001) * (hiss + 0.7 * Math.sin(turn * 200 * s));
    }
    for (const at of song.hats) {
      const s = since(at);
      if (s < 0.08) v += 0.12 * Math.exp(-s * 70) * sizzle;
    }
    for (const { at, hz } of song.bass) {
      const s = since(at);
      if (s < 0.3) v += 0.3 * Math.min(1, s / 0.01) * Math.exp(-s * 6) * Math.sin(turn * hz * s);
    }
    v += song.pad * 0.12 * (Math.sin(turn * 440 * t) + Math.sin(turn * 554.4 * t) + Math.sin(turn * 659.3 * t));
    out[i] = v;
  }
  return out;
}

/** As the phone listens: every sample once for the kicks, a window 60 times a second for the rest. */
function listen(sound: Float32Array): Hits {
  const kicks = new KickDetector(SR);
  const bands = new BandTracker();
  bands.useExternalKick(true);
  const hits: Hits = { bpm: null, kicks: [], sub: [], snare: [], vocal: [], hats: [] };
  let fed = 0;
  for (let f = 0; Math.floor((f * SR) / FPS) <= sound.length; f++) {
    const end = Math.floor((f * SR) / FPS);
    kicks.process(sound.subarray(fed, end));
    fed = end;
    const found = kicks.drain();
    for (const k of found.kicks) {
      hits.kicks.push(Math.round(k * 1000) / 1000);
      bands.externalKick();
    }
    hits.bpm = found.locked ? Math.round(found.bpm * 10) / 10 : null;
    const window = new Float32Array(N);
    for (let i = 0; i < N; i++) window[i] = end - N + i >= 0 ? sound[end - N + i] : 0;
    for (const b of bands.process(window, SR, 1 / FPS)) {
      if (b.onset && b.id !== 'kick') hits[b.id as Exclude<BandId, 'kick'>].push(f);
    }
  }
  return hits;
}

const read = () => JSON.parse(readFileSync(FILE, 'utf8')) as { about: string; songs: (Song & { hits: Hits })[] };
let file = read();

if (process.env.WRITE_DRUM_HITS) {
  // One line for a song, one for each kind of hit: short, and easy to compare.
  const songs = file.songs.map(({ hits: _old, ...song }) => {
    const lines = Object.entries(listen(play(song))).map(([k, v]) => `      ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
    return `    {\n      ${JSON.stringify(song).slice(1, -1)},\n      "hits": {\n${lines.map((l) => `  ${l}`).join(',\n')}\n      }\n    }`;
  });
  writeFileSync(FILE, `{\n  "about": ${JSON.stringify(file.about)},\n  "songs": [\n${songs.join(',\n')}\n  ]\n}\n`);
  file = read();
}

describe('the hits the iPhone app has to find too', () => {
  it.each(file.songs.map((s) => [s.name, s] as const))('%s', (_, song) => {
    expect(listen(play(song))).toEqual(song.hits);
  });

  it('has songs worth checking', () => {
    const [house, hiphop, pad] = file.songs;
    expect(house.hits.bpm).toBeCloseTo(house.bpm, 0);
    // This one it gets wrong, on the web too. The phone corrects it (BeatJudge.swift).
    expect(Math.abs(hiphop.hits.bpm! - hiphop.bpm)).toBeGreaterThan(10);
    expect(house.hits.kicks.length).toBeGreaterThan(25);
    expect(house.hits.snare.length).toBeGreaterThan(8);
    expect(house.hits.hats.length).toBeGreaterThan(20);
    expect(hiphop.hits.snare.length).toBeGreaterThan(6);
    expect(pad.hits.kicks).toEqual([]);
  });
});
