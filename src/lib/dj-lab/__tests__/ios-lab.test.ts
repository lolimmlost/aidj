// @vitest-environment node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fitOctave, type TrackAnalysis } from '../analysis';
import { MAX_STRETCH, rankCandidates, rankJumps, type LabSong } from '../crate';
import { takeRecipe } from '../known-takes';
import { measureLock } from '../lock';
import { autoPick } from '../pick';
import { incomingGains, outgoingGains, planJump, planTransition, sampleCurve, type PlanOptions, type Recipe } from '../plan';
import { continuation, type SavedSet } from '../sets';
import type { LabVote } from '../votes';
import { track } from './fixtures';

/**
 * The iPhone app has the Lab's rules in Swift (mobile/ios/AIDJKit, Lab*.swift). Both go through these made-up songs and
 * have to come to the same: this test checks the web's answers against the file, LabTests.swift the app's.
 *
 * Changed a rule here on purpose? Change it there too, and write the file anew: LAB_FIXTURE=write npx vitest run ios-lab
 */
const FILE = fileURLToPath(new URL('../../../../mobile/ios/fixtures/lab.json', import.meta.url));

/** The same "random" numbers every time (mulberry32). */
function dice(seed: number) {
  let s = seed;
  const roll = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (lo: number, hi: number) => lo + Math.floor(roll() * (hi - lo + 1));
  return { roll, between, one: <T,>(of: readonly T[]) => of[between(0, of.length - 1)] };
}

const r1 = (x: number) => Math.round(x * 10) / 10;

function songs() {
  const d = dice(7);
  return Array.from({ length: 26 }, (_, n) => {
    const bpm = d.one([86, 100, 118, 122, 124, 125.5, 126, 128, 130, 140, 150, 172]);
    const four = (lo: number, hi: number) => d.between(lo, hi) * 4;
    const sections: [number, number][] = [[four(2, 10), -30]];
    // every eighth song has no drop
    if (n % 8 !== 7) for (let k = d.between(1, 4); k > 0; k--) sections.push([four(4, 12), -11 + d.between(-2, 2)], [four(1, 9), -27]);
    else sections.push([four(20, 30), -26]);
    sections.push([four(1, 10), -24]);
    const barLen = 240 / bpm;
    const a = track(sections, { version: 2, bpm, barLen, bar0: r1(d.roll() * 4) / 10, gridConf: r1(d.roll()) });
    const near = (v: number) => r1(v + d.roll() * 1.6 - 0.8);
    const first = d.between(0, 2) * 4;
    const last = a.nBars - 1 - d.between(0, 3) * 4;
    const analysis: TrackAnalysis = {
      ...a,
      duration: Math.round(a.nBars * barLen),
      el: a.el.map(near),
      ek: [],
      eh: [],
      ef: [],
      kw: a.kw.map(near),
      first,
      last,
      intro: sections[0][0] - first,
      outro: d.one([4, 8, 16, 32, 40]),
    };
    if (analysis.drops.length > 1 && d.roll() < 0.4) analysis.drop = analysis.drops[1];
    const song: LabSong = { id: `s${n}`, title: `Song ${n}`, artist: d.one(['Ana', 'Bob', 'Cleo & Dan', 'Eve feat. Ana', 'ana']), duration: analysis.duration };
    return { song, analysis, liked: d.roll() < 0.3 };
  });
}

function recipe(d: ReturnType<typeof dice>): Recipe | undefined {
  if (d.roll() < 0.45) return undefined;
  const r: Recipe = {};
  if (d.roll() < 0.35) r.exit = d.one(['section', 'next-drop', 'end'] as const);
  if (d.roll() < 0.35) r.entry = d.one(['first-drop', 'main-drop', 'intro'] as const);
  if (d.roll() < 0.3) r.bass = d.one(['swap', 'sweep'] as const);
  if (d.roll() < 0.3) r.bars = d.one([4, 8, 16, 32]);
  if (d.roll() < 0.3) r.kill = d.one([0.5, 1, 2, 4, 8]);
  if (d.roll() < 0.3) r.depth = d.one(['sub', 'full', 'rise'] as const);
  if (d.roll() < 0.15) r.mode = d.one(['dropchain', 'classic'] as const);
  if (d.roll() < 0.1) r.outAt = d.between(0, 160);
  return r;
}

/** Kicks on every beat and a little noise between them, as the tests of both sides make it. */
function beats(seconds: number, sr: number, bpm: number, at: number): Float32Array {
  const x = new Float32Array(Math.floor(seconds * sr));
  const beat = 60 / bpm;
  for (let i = 0; i < x.length; i++) {
    const t = i / sr - at;
    if (t < 0) continue;
    const since = t - Math.floor(t / beat) * beat;
    const off = since - beat / 2;
    const noise = ((i * 1103515245 + 12345) % 2147483648) / 1073741824 - 1;
    x[i] = 0.7 * Math.exp(-since * 25) * Math.sin(2 * Math.PI * 55 * since) + (since < 0.004 ? 0.3 * noise : 0) + (off >= 0 && off < 0.02 ? 0.1 * noise : 0);
  }
  return x;
}

function make() {
  const all = songs();
  const d = dice(11);
  const plans = Array.from({ length: 220 }, () => {
    const a = d.between(0, all.length - 1);
    const A = all[a].analysis;
    const setBpm = r1(A.bpm * (0.95 + d.roll() * 0.1));
    // mostly songs that go together
    const near = all.map((_, i) => i).filter((i) => i !== a && Math.abs(setBpm / fitOctave(all[i].analysis, setBpm).bpm - 1) <= MAX_STRETCH);
    const b = near.length && d.roll() < 0.85 ? d.one(near) : (a + d.between(1, all.length - 1)) % all.length;
    const o: PlanOptions = { mode: d.roll() < 0.8 ? 'dropchain' : 'classic', fromBar: d.between(0, Math.floor(A.nBars * 0.9)), floorBar: d.roll() < 0.4 ? 0 : A.de, setBpm, recipe: recipe(d), hard: d.roll() < 0.6 };
    const fitted = fitOctave(all[b].analysis, setBpm);
    const jump = Math.abs(setBpm / fitted.bpm - 1) > MAX_STRETCH;
    const plan = jump ? planJump(A, all[b].analysis, o) : planTransition(A, fitted, o);
    if (plan && d.roll() < 0.2) plan.hold = Math.min(4, plan.N);
    // where it opens and closes, at a few moments
    const gains = !plan
      ? []
      : Array.from({ length: 5 }, () => {
          const t = d.between(-1, (plan.N + 3) * 8) / 8;
          const i = incomingGains(plan, t);
          const g = outgoingGains(plan, t);
          return [t, i.lo, i.mid, i.hi, g.lo, g.mid, g.hi];
        });
    return { a, b, o, plan, gains };
  });
  const curves = plans
    .filter((p) => p.plan)
    .slice(0, 12)
    .map((p) => {
      const c = sampleCurve((t) => outgoingGains(p.plan!, t).lo, 0, p.plan!.N + 1);
      return { of: plans.indexOf(p), length: c.length, sum: c.reduce((s, v) => s + v, 0) };
    });
  const pool = all.map(({ song, analysis }) => ({ song, analysis }));
  const liked = new Set(all.filter((s) => s.liked).map((s) => s.song.id));
  const p = dice(23);
  const picks = Array.from({ length: 60 }, () => {
    const now = d.between(0, all.length - 1);
    const setBpm = r1(all[now].analysis.bpm * (0.97 + d.roll() * 0.06));
    const window = d.one([{ down: 4, up: 4 }, { down: 0, up: 8 }, { down: 2, up: 1 }]);
    // sometimes everything that goes with it has been played
    const dry = d.roll() < 0.25;
    const played = all.filter((s) => d.roll() < 0.3 || (dry && Math.abs(setBpm / fitOctave(s.analysis, setBpm).bpm - 1) <= MAX_STRETCH)).map((s) => s.song.id);
    const last = d.roll() < 0.5 ? undefined : { dir: d.one(['up', 'down'] as const), since: d.between(0, 5) };
    const ref = (i: number) => ({ id: d.roll() < 0.2 ? `old${i}` : all[i].song.id, title: all[i].song.title, artist: all[i].song.artist });
    const thumbs = Array.from({ length: d.between(0, 5) }, () => ({ a: ref(d.roll() < 0.7 ? now : d.between(0, 25)), b: ref(d.between(0, 25)), thumb: d.one(['up', 'down'] as const) }));
    const votes = thumbs.map((t, i) => ({ ...t, kind: 'flag', id: `v${i}`, at: '2026-01-01' }) as unknown as LabVote);
    const o = { setBpm, played: new Set(played), mode: 'dropchain' as const, liked };
    const proven = p.roll() < 0.5 ? Array.from({ length: p.between(1, 4) }, () => p.one(all).song.id) : undefined;
    const pick = autoPick({ ...pool[now] }, pool, { ...o, window, last, proven }, votes);
    return {
      now,
      setBpm,
      window,
      played,
      last,
      thumbs,
      proven,
      ranked: rankCandidates(pool[now], pool, { ...o, window }).map((c) => [c.song.id, c.score]),
      jumps: rankJumps(pool[now], pool, { ...o, last }).map((c) => c.song.id),
      pick: pick && { id: pick.song.id, why: pick.why },
    };
  });
  const locks = [
    { bpmA: 126, bpmB: 128, late: 0.007, off: 1, overlap: 15 },
    { bpmA: 124, bpmB: 121, late: -0.012, off: 1.0003, overlap: 15 },
    { bpmA: 140, bpmB: 140, late: 0.0004, off: 1, overlap: 7 },
    { bpmA: 126, bpmB: 126, late: 0.21, off: 1, overlap: 15 },
  ].map((c) => {
    const sr = 22050;
    const rateA = 1.01;
    // both at the same tempo, or a trace off it
    const rateB = ((c.bpmA * rateA) / c.bpmB) * c.off;
    const input = { a: beats(20, sr, c.bpmA, 0.5), aSr: sr, b: beats(20, sr, c.bpmB, 0.5 + c.late), bSr: sr, aStart: 0.5 + (60 / c.bpmA) * 4, bStart: 0.5 + (60 / c.bpmB) * 4, rateA, rateB, overlap: c.overlap };
    return { ...c, lock: measureLock(input) };
  });
  // a mix you chose for two songs, asked for again
  const takes = plans
    .filter((c) => c.plan && !c.plan.jump)
    .slice(0, 120)
    .map(({ a, b, o, plan }) => {
      const take = { kind: plan!.kind, bars: plan!.N, entryA: p.roll() < 0.1 ? null : plan!.entryA, cueB: p.roll() < 0.1 ? null : plan!.cueB };
      const B = fitOctave(all[b].analysis, o.setBpm);
      const asked = takeRecipe(take, B);
      const from = p.roll() < 0.8 ? 0 : o.fromBar;
      return { a, b, take, recipe: asked, o: { mode: o.mode, fromBar: from, floorBar: o.floorBar, setBpm: o.setBpm, hard: o.hard }, plan: planTransition(all[a].analysis, B, { ...o, fromBar: from, recipe: asked }) };
    });
  return { songs: all, plans, curves, picks, locks, takes, replays: replays() };
}

/** Sets that play others again, whole or not, and where that leaves each of them. */
function replays() {
  const d = dice(31);
  const day = (n: number) => new Date(Date.UTC(2026, 10, n, 20)).toISOString();
  return Array.from({ length: 40 }, () => {
    const track = (id: string, i: number) => ({ id, title: id, artist: 'Ana', at: i * 200, ...(i ? { kind: 'swap', bars: 16, cues: d.roll() < 0.8 ? { entryA: 64, cueB: d.between(0, 12) * 4 } : undefined } : {}) });
    const set = (id: string, n: number, ids: string[], replayOf?: string) => ({ id, startedAt: day(n), updatedAt: day(n), setBpm: 126, mode: 'dropchain', tracks: ids.map(track), ...(replayOf ? { replayOf } : {}) }) as unknown as SavedSet;
    const ids = Array.from({ length: d.between(2, 8) }, (_, i) => `s${i}`);
    const old = set('old', 10, ids);
    const others = Array.from({ length: d.between(0, 4) }, (_, i) => {
      const from = d.roll() < 0.5 ? 0 : d.between(0, ids.length - 1);
      const some = ids.slice(from, d.between(from + 1, ids.length));
      // some leave out a song, or go on with others
      if (some.length > 2 && d.roll() < 0.3) some.splice(1, 1);
      if (d.roll() < 0.3) some.push('else');
      return set(`r${i}`, d.between(5, 25), some, d.one(['old', 'old', undefined, 'another']));
    });
    // the same moment twice would leave the order open
    const sets = others.filter((r, i) => !others.slice(0, i).some((q) => q.startedAt === r.startedAt));
    const stopped = continuation(old, [old, ...sets]);
    return { set: old, sets: [old, ...sets], stopped: stopped && { from: stopped.from, fromBar: stopped.fromBar } };
  });
}

/** Where the two aren't the same. The last digits of a sine depend on the machine: a billionth is no difference. */
function differences(a: unknown, b: unknown, at = ''): string[] {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 ? [] : [`${at}: ${a}, in the file ${b}`];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b ? [] : [`${at}: ${JSON.stringify(a)}, in the file ${JSON.stringify(b)}`];
  if (Array.isArray(a) !== Array.isArray(b)) return [`${at}: a list and not a list`];
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => differences(x[k], y[k], `${at}/${k}`));
}

describe("the iPhone app's Lab", () => {
  it('sees a difference, but not one of the machine', () => {
    expect(differences({ a: [1, 0.1 + 0.2] }, { a: [1, 0.3] })).toEqual([]);
    expect(differences({ a: [1, 2], b: null }, { a: [1, 2.001, 3], b: 0 })).toHaveLength(3);
    expect(differences([], {})).toHaveLength(1);
  });

  it('goes by the same rules as this one', () => {
    const made = JSON.parse(JSON.stringify(make()));
    if (process.env.LAB_FIXTURE === 'write') {
      // a line for each case: a changed rule shows up as the cases it changes
      const lines = Object.entries(made).map(([k, v]) => `"${k}": [\n${(v as unknown[]).map((x) => JSON.stringify(x)).join(',\n')}\n]`);
      writeFileSync(FILE, `{\n${lines.join(',\n')}\n}\n`);
    }
    expect(differences(made, JSON.parse(readFileSync(FILE, 'utf8')))).toEqual([]);
  });
});
