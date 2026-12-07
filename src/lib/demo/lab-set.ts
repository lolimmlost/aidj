/**
 * The demo's ready-made Lab set (VITE_DEMO_MODE): a fixed order of demo-library songs, each with the
 * transition it comes in with, played as a looping replay so a visitor hears the Lab mix with no setup.
 * The songs are the demo Navidrome's ids; the recipes were picked by ear in the Lab.
 */
import type { LabSong } from '@/lib/dj-lab/crate';
import type { ReplayEntry } from '@/lib/dj-lab/engine';
import type { MixMode, Recipe } from '@/lib/dj-lab/plan';
import data from './lab-set.json';

export interface DemoLabSet {
  name: string;
  setBpm: number;
  mode: MixMode;
  tracks: (LabSong & { recipe?: Recipe })[];
}

export const demoLabSet = data as DemoLabSet;

export function demoSetEntries(set: DemoLabSet = demoLabSet): ReplayEntry[] {
  return set.tracks.map(({ recipe, ...song }, i) => ({ song, recipe: i === 0 ? undefined : recipe }));
}
