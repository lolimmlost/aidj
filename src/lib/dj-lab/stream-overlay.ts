/** Tells the server what the set plays, for the now-playing picture in OBS. Only once you have asked for its address. */
import type { EngineSnapshot, LabEngine } from './engine';

const ENDPOINT = '/api/dj/stream-overlay';
const ON_KEY = 'aidj:dj-lab:stream-overlay';
const AGAIN_MS = 20_000;

type Watched = Pick<LabEngine, 'getSnapshot' | 'subscribe'>;

const isOn = () => {
  try {
    return localStorage.getItem(ON_KEY) === '1';
  } catch {
    return false;
  }
};

/** What to show, or nothing when no set plays. */
export function overlayOf(snap: EngineSnapshot) {
  if (!snap.now || (snap.status !== 'playing' && snap.status !== 'paused')) return {};
  const { now, next } = snap;
  const brief = (s: { title: string; artist: string }) => ({ title: s.title, artist: s.artist });
  return {
    now: brief(now.song),
    next: next?.song && next.state !== 'failed' ? brief(next.song) : undefined,
    bpm: Math.round(now.analysis.bpm * now.rate),
  };
}

let watching: LabEngine | Watched | null = null;
let told = '{}';

function tell(again = false) {
  if (!watching || !isOn()) return;
  const body = JSON.stringify(overlayOf(watching.getSnapshot()));
  if (body === told && (!again || body === '{}')) return;
  told = body;
  void fetch(ENDPOINT, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body }).catch(() => {});
}

/** Once per page load, like the engine: the set plays on while you look at another page of the app. */
export function watchOverlay(engine: Watched) {
  if (watching) return;
  watching = engine;
  engine.subscribe(() => tell());
  setInterval(() => tell(true), AGAIN_MS);
  tell();
}

/** The address for OBS, and from now on the server hears what plays. */
export async function overlayUrl(fresh = false): Promise<string> {
  const r = await fetch(fresh ? `${ENDPOINT}?new=1` : ENDPOINT, { method: fresh ? 'POST' : 'GET', credentials: 'include' });
  if (!r.ok) throw new Error(`the server said ${r.status}`);
  const { data } = (await r.json()) as { data: { key: string } };
  try {
    localStorage.setItem(ON_KEY, '1');
  } catch {
    // without storage it can't be remembered
  }
  told = '';
  tell(true);
  return `${location.origin}${ENDPOINT}?key=${data.key}`;
}
