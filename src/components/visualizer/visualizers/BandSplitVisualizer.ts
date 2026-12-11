import type { Visualizer, VisualizerContext } from '../types';
import type { BandId, BandState } from '../bands';

/**
 * Band split: five 2D shapes, one per band, each still until its band moves.
 * SUB swells · KICK punches · SNARE snaps a shutter open · VOCAL ripples a ribbon · HATS spark.
 * Shapes read `audioData.bands` (bands.ts): `level` for what's sounding, `env` for the hit and its
 * fall, `hits` to vary each hit. A row when the screen is wide, a column when it's tall.
 */

const ORDER: BandId[] = ['sub', 'kick', 'snare', 'vocal', 'hats'];
const LABEL: Record<BandId, string> = { sub: 'SUB', kick: 'KICK', snare: 'SNARE', vocal: 'VOX', hats: 'HATS' };

// Per-band smoothed level (shapes ease toward it), so nothing jitters between frames.
const smooth: Record<BandId, number> = { sub: 0, kick: 0, snare: 0, vocal: 0, hats: 0 };
let ribbonPhase = 0;

const IDLE: BandState = { id: 'sub', level: 0, env: 0, onset: false, hits: 0 };

function pick(bands: BandState[] | undefined, id: BandId): BandState {
  return bands?.find((b) => b.id === id) ?? IDLE;
}

function colorFor(ctx: VisualizerContext, i: number): string {
  const g = ctx.colors.gradient;
  return g.length ? g[i % g.length] : ctx.colors.primary;
}

/** Deterministic 0–1 noise from an integer (same hit → same spark pattern). */
function hash(n: number): number {
  const x = Math.sin(n * 127.1) * 43758.5453;
  return x - Math.floor(x);
}

function drawSub(c: CanvasRenderingContext2D, x: number, y: number, r: number, b: BandState, lvl: number, col: string) {
  const radius = r * (0.45 + lvl * 0.5);
  const grad = c.createRadialGradient(x, y, 0, x, y, radius);
  grad.addColorStop(0, col);
  grad.addColorStop(1, 'transparent');
  c.globalAlpha = 0.35 + lvl * 0.55;
  c.fillStyle = grad;
  c.beginPath();
  c.arc(x, y, radius, 0, Math.PI * 2);
  c.fill();
  // A slow ring rolls out on each hit
  if (b.env > 0.02) {
    c.globalAlpha = b.env * 0.8;
    c.strokeStyle = col;
    c.lineWidth = 2 + b.env * 4;
    c.beginPath();
    c.arc(x, y, radius + (1 - b.env) * r * 0.55, 0, Math.PI * 2);
    c.stroke();
  }
}

function drawKick(c: CanvasRenderingContext2D, x: number, y: number, r: number, b: BandState, lvl: number, col: string) {
  const punch = b.env * b.env;
  const side = r * (0.42 + punch * 0.5 + lvl * 0.08);
  c.save();
  c.translate(x, y);
  // Every other hit turns it 45°: the beat reads as a back-and-forth
  c.rotate(((b.hits % 2) * Math.PI) / 4 + punch * 0.12);
  c.globalAlpha = 0.55 + punch * 0.45;
  c.fillStyle = col;
  c.fillRect(-side / 2, -side / 2, side, side);
  // Shockwave square
  if (b.env > 0.02) {
    const s2 = side + (1 - b.env) * r * 0.9;
    c.globalAlpha = b.env * 0.7;
    c.strokeStyle = col;
    c.lineWidth = 3;
    c.strokeRect(-s2 / 2, -s2 / 2, s2, s2);
  }
  c.restore();
}

function drawSnare(c: CanvasRenderingContext2D, x: number, y: number, r: number, b: BandState, lvl: number, col: string) {
  const open = b.env;
  const h = r * 1.3;
  const w = r * 0.22;
  const gap = r * 0.06 + open * r * 0.55;
  c.globalAlpha = 0.5 + open * 0.5;
  c.fillStyle = col;
  c.fillRect(x - gap / 2 - w, y - h / 2, w, h);
  c.fillRect(x + gap / 2, y - h / 2, w, h);
  // The crack: a bright line through the opening, only at the hit
  if (open > 0.3) {
    c.globalAlpha = (open - 0.3) * 1.4;
    c.fillStyle = '#ffffff';
    c.fillRect(x - 1.5, y - h * 0.5 * open, 3, h * open);
  }
  // Body: a faint fill between the bars while the snare rings
  c.globalAlpha = lvl * 0.25;
  c.fillStyle = col;
  c.fillRect(x - gap / 2, y - h / 2, gap, h);
}

function drawVocal(c: CanvasRenderingContext2D, x: number, y: number, r: number, b: BandState, lvl: number, col: string) {
  const len = r * 1.8;
  const amp = r * (0.04 + lvl * 0.42);
  // A hit tightens the wave for a moment
  const waves = 1.5 + b.env * 2.5;
  c.globalAlpha = 0.45 + lvl * 0.55;
  c.strokeStyle = col;
  c.lineCap = 'round';
  for (let strand = 0; strand < 3; strand++) {
    c.lineWidth = strand === 0 ? 4 : 1.5;
    c.beginPath();
    for (let i = 0; i <= 48; i++) {
      const u = i / 48;
      const px = x - len / 2 + u * len;
      const taper = Math.sin(Math.PI * u);
      const py = y + Math.sin(u * waves * Math.PI * 2 + ribbonPhase + strand * 0.9) * amp * taper * (1 - strand * 0.25);
      if (i === 0) c.moveTo(px, py);
      else c.lineTo(px, py);
    }
    c.stroke();
  }
}

function drawHats(c: CanvasRenderingContext2D, x: number, y: number, r: number, b: BandState, lvl: number, col: string) {
  const n = 4;
  const cell = (r * 1.4) / n;
  const x0 = x - (cell * (n - 1)) / 2;
  const y0 = y - (cell * (n - 1)) / 2;
  c.fillStyle = col;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const k = i * n + j;
      // Each hit lights its own scatter of sparks
      const lit = hash(b.hits * 31 + k) < 0.4 ? b.env : 0;
      const a = 0.12 + lvl * 0.25 + lit * 0.75;
      const s = cell * (0.12 + lit * 0.3);
      c.globalAlpha = Math.min(1, a);
      c.beginPath();
      c.arc(x0 + j * cell, y0 + i * cell, s, 0, Math.PI * 2);
      c.fill();
    }
  }
}

const DRAW: Record<BandId, typeof drawSub> = { sub: drawSub, kick: drawKick, snare: drawSnare, vocal: drawVocal, hats: drawHats };

export const BandSplitVisualizer: Visualizer = {
  name: 'Band Split',
  id: 'band-split',

  init: () => {
    for (const id of ORDER) smooth[id] = 0;
    ribbonPhase = 0;
  },

  render: (ctx: VisualizerContext) => {
    const { ctx: c, width, height, audioData, colors, deltaTime } = ctx;
    const dt = Math.min(deltaTime, 0.05);
    const bands = audioData.bands;

    // Soft trail
    c.globalAlpha = 0.32;
    c.fillStyle = colors.background;
    c.fillRect(0, 0, width, height);

    const wide = width > height * 1.15;
    const cells = ORDER.length;
    const cellW = wide ? width / cells : width;
    const cellH = wide ? height : height / cells;
    const r = Math.min(cellW, cellH) * 0.36;
    const vocal = pick(bands, 'vocal');
    ribbonPhase += dt * (1.2 + vocal.level * 5);

    const labelSize = Math.max(10, Math.min(13, r * 0.18));
    c.font = `600 ${labelSize}px "JetBrains Mono", ui-monospace, monospace`;
    c.textAlign = 'center';
    c.textBaseline = 'top';

    ORDER.forEach((id, i) => {
      const b = pick(bands, id);
      smooth[id] += (b.level - smooth[id]) * Math.min(1, dt * (id === 'sub' ? 4 : 10));
      const cx = wide ? cellW * (i + 0.5) : width / 2;
      const cy = wide ? height / 2 : cellH * (i + 0.5);
      const col = colorFor(ctx, i);
      DRAW[id](c, cx, cy, r, b, smooth[id], col);
      c.globalAlpha = 0.35 + b.env * 0.5;
      c.fillStyle = col;
      c.fillText(LABEL[id], cx, cy + r * (wide ? 0.95 : 0.78));
    });
    c.globalAlpha = 1;
  },
};
