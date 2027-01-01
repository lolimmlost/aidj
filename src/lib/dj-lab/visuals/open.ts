/**
 * The set's visuals: over the whole screen, or in a window of their own, which leaves the Lab's controls free and
 * which OBS can capture. That window is empty and drawn from here: a second copy of the app would take the set over.
 */
import { getCoverArtUrl } from '@/components/ui/album-art';
import { BandTracker } from '@/components/visualizer/bands';
import { attachKickWorklet, type KickWorklet } from '@/components/visualizer/kick-worklet-node';
import type { EngineSnapshot } from '../engine';
import { Hits } from './hits';
import { Sleeves, type SleevesSong } from './sleeves';

const LIGHT_KEY = 'aidj:dj-lab:visuals-light';
/** More pixels than this across hardly show in motion, and cost the most. */
const MOST_PIXELS = 1920;
const HIDE_MS = 2500;

export interface Played {
  getSnapshot(): EngineSnapshot;
  tapOutput(): { node: AnalyserNode; release(): void } | null;
}

let close: (() => void) | null = null;

export const closeVisuals = () => close?.();

/** Call it in a tap: browsers allow a window or the full screen only then. False: nothing plays, or the window was blocked. */
export function openVisuals(engine: Played, own: boolean): boolean {
  closeVisuals();
  const tap = engine.tapOutput();
  if (!tap) return false;
  const win = own ? window.open('', 'aidj-visuals', 'popup,width=1280,height=720') : window;
  if (!win) {
    tap.release();
    return false;
  }
  const doc = win.document;
  const host = doc.createElement('div');
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:#000;touch-action:none;user-select:none;-webkit-user-select:none';
  const canvas = doc.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%';
  const bar = doc.createElement('div');
  bar.style.cssText = 'position:absolute;top:max(12px,env(safe-area-inset-top));right:12px;display:flex;gap:8px;transition:opacity .3s';
  host.append(canvas, bar);
  if (own) {
    doc.title = 'AIDJ visuals';
    doc.body.replaceChildren(host);
    doc.body.style.margin = '0';
  } else doc.body.append(host);

  let light = true;
  try {
    light = localStorage.getItem(LIGHT_KEY) !== '0';
  } catch {
    // light it is
  }
  const scene = new Sleeves(light);
  const hits = new Hits();
  const ears = new BandTracker();
  const wave = new Float32Array(tap.node.fftSize);
  const song: SleevesSong = { title: '' };
  let songId = '';
  let worklet: KickWorklet | null = null;
  let closed = false;
  let frame = 0;
  let last = 0;
  let slow = 0;
  let sharp = 1;
  let finger: { x: number; y: number } | undefined;
  let hide = 0;

  void attachKickWorklet(tap.node, (m) => m.kicks.length && ears.externalKick(), 1, () => closed).then((w) => {
    if (closed) return w?.detach();
    worklet = w;
    if (w) ears.useExternalKick(true);
  });

  const follow = () => {
    const now = engine.getSnapshot().now?.song;
    if (!now || now.id === songId) return;
    songId = now.id;
    song.title = now.title;
    // the old cover until the new one is there
    const url = getCoverArtUrl(now.albumId ?? now.id, 600);
    const img = new Image();
    img.onload = () => songId === now.id && (song.cover = img);
    img.onerror = () => songId === now.id && (song.cover = undefined);
    if (url) img.src = url;
    else song.cover = undefined;
  };

  const draw = (at: number) => {
    if (closed) return;
    frame = win.requestAnimationFrame(draw);
    const dt = last ? (at - last) / 1000 : 1 / 60;
    last = at;
    // a second of slow pictures: fewer pixels
    slow = dt > 0.25 ? slow : Math.max(0, slow + (dt > 1 / 42 ? dt : -dt / 2));
    if (slow > 1 && sharp > 0.5) {
      sharp *= 0.75;
      slow = 0;
    }
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    const pixels = Math.min(win.devicePixelRatio || 1, MOST_PIXELS / Math.max(w, h)) * sharp;
    const width = Math.round(w * pixels);
    const height = Math.round(h * pixels);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    follow();
    tap.node.getFloatTimeDomainData(wave);
    const now = hits.next(ears.process(wave, tap.node.context.sampleRate, dt), dt, finger);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.setTransform(pixels, 0, 0, pixels, 0, 0);
    scene.move(now, w, h);
    scene.draw(ctx, now, song, pixels);
  };

  const full = () => {
    if (doc.fullscreenElement) void doc.exitFullscreen();
    // an iPhone has no full screen for a page: the picture covers the page there
    else void host.requestFullscreen?.().catch(() => undefined);
  };
  const look = () => {
    light = !light;
    scene.setLight(light);
    try {
      localStorage.setItem(LIGHT_KEY, light ? '1' : '0');
    } catch {
      // not remembered
    }
  };
  const button = (text: string, act: () => void) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.style.cssText = 'font:600 14px system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.7);border:0;border-radius:99px;padding:10px 16px;cursor:pointer';
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', act);
    bar.append(b);
  };
  const show = () => {
    bar.style.opacity = '1';
    bar.style.pointerEvents = 'auto';
    host.style.cursor = '';
    clearTimeout(hide);
    hide = window.setTimeout(() => {
      bar.style.opacity = '0';
      bar.style.pointerEvents = 'none';
      host.style.cursor = 'none';
    }, HIDE_MS);
  };
  const place = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !doc.fullscreenElement) close?.();
    else if (e.key === 'f') full();
    else if (e.key === 'l') look();
  };
  // leaving the full screen leaves the visuals too, but not their own window
  const onFull = () => !own && !doc.fullscreenElement && close?.();
  const onGone = () => close?.();

  host.addEventListener('pointerdown', (e) => (finger = place(e)));
  host.addEventListener('pointermove', (e) => {
    show();
    if (finger) finger = place(e);
  });
  for (const end of ['pointerup', 'pointercancel', 'pointerleave'] as const) host.addEventListener(end, () => (finger = undefined));
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('fullscreenchange', onFull);
  window.addEventListener('pagehide', onGone);
  if (own) win.addEventListener('pagehide', onGone);
  button('Light / dark', look);
  if (own) button('Full screen', full);
  button('Close', () => close?.());

  close = () => {
    close = null;
    closed = true;
    win.cancelAnimationFrame(frame);
    clearTimeout(hide);
    worklet?.detach();
    tap.release();
    doc.removeEventListener('keydown', onKey);
    doc.removeEventListener('fullscreenchange', onFull);
    window.removeEventListener('pagehide', onGone);
    if (own) {
      win.removeEventListener('pagehide', onGone);
      win.close();
    } else {
      if (doc.fullscreenElement === host) void doc.exitFullscreen();
      host.remove();
    }
  };
  show();
  if (!own) full();
  frame = win.requestAnimationFrame(draw);
  return true;
}
