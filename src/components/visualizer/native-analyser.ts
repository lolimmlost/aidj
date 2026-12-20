/**
 * A stand-in for the player's AnalyserNode when the iOS app plays natively (AVPlayer).
 *
 * Native playback never passes through Web Audio, so the real analyser hears nothing and every
 * visualizer sits still. The native plugin taps the playing audio instead and sends `audioFrame`
 * events: a mono window of the mix, 2048 samples, ~60 per second (NativeVisualizer.swift). This
 * class keeps the latest window and answers the few AnalyserNode calls the visualizers make
 * (useAudioAnalyzer.ts), computing the spectrum the way Web Audio does (Blackman window,
 * smoothing 0.8, -100…-30 dB), so bands.ts and every scene work unchanged.
 *
 * Frames flow only while someone is listening: start() / stop() are counted and turn the native
 * tap's frames on and off. Older native builds don't have setVisualizer; the frames then never
 * come and the analyser reads silence, like before.
 */
import type { PluginListenerHandle } from '@capacitor/core';
import { NativeAudio } from '@/lib/mobile/native-audio';
import { fft } from './bands';

const FFT_SIZE = 2048;
const MIN_DB = -100;
const MAX_DB = -30;
const SMOOTHING = 0.8;
/** No frame for this long → silence (paused, backgrounded, AirPlay). */
const STALE_MS = 250;
/** Extra visual delay in ms, for tuning sync on the phone (Eruda: localStorage.setItem(...)). */
export const VIZ_OFFSET_KEY = 'aidj-viz-offset-ms';

export class NativeAnalyser {
  readonly isNativeAnalyser = true;
  readonly fftSize = FFT_SIZE;
  readonly frequencyBinCount = FFT_SIZE / 2;
  readonly context = { sampleRate: 44100 };

  private wave = new Float32Array(FFT_SIZE);
  private lastFrameAt = 0;
  private spectrumFresh = false;
  private readonly re = new Float32Array(FFT_SIZE);
  private readonly im = new Float32Array(FFT_SIZE);
  private readonly window = new Float32Array(FFT_SIZE);
  private readonly smoothed = new Float32Array(FFT_SIZE / 2);
  private readonly bytes = new Uint8Array(FFT_SIZE / 2);
  private users = 0;
  private handle: Promise<PluginListenerHandle> | null = null;
  /** Frames received, for diagnostics. */
  frames = 0;

  constructor() {
    for (let i = 0; i < FFT_SIZE; i++) {
      const x = (2 * Math.PI * i) / FFT_SIZE;
      this.window[i] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
    }
  }

  start(): void {
    if (this.users++ > 0) return;
    this.handle = NativeAudio.addListener('audioFrame', (f) => this.onFrame(f.sr, f.pcm));
    NativeAudio.setVisualizer({ enabled: true, offsetMs: readOffsetMs() }).catch(() => {});
  }

  stop(): void {
    if (this.users === 0 || --this.users > 0) return;
    const h = this.handle;
    this.handle = null;
    void h?.then((x) => x.remove());
    NativeAudio.setVisualizer({ enabled: false }).catch(() => {});
  }

  /** Decode one frame (exposed for tests). */
  onFrame(sampleRate: number, pcm: string): void {
    const bin = atob(pcm);
    const n = Math.min(FFT_SIZE, bin.length >> 1);
    for (let i = 0; i < n; i++) {
      const lo = bin.charCodeAt(2 * i);
      const hi = bin.charCodeAt(2 * i + 1);
      let v = (hi << 8) | lo;
      if (v >= 0x8000) v -= 0x10000;
      this.wave[i] = v / 32768;
    }
    for (let i = n; i < FFT_SIZE; i++) this.wave[i] = 0;
    if (sampleRate > 0) this.context.sampleRate = sampleRate;
    this.lastFrameAt = performance.now();
    this.spectrumFresh = false;
    this.frames++;
  }

  private stale(): boolean {
    return performance.now() - this.lastFrameAt > STALE_MS;
  }

  /** Frames are arriving (false while paused, backgrounded, on AirPlay or on an older app build). */
  fresh(): boolean {
    return !this.stale();
  }

  getFloatTimeDomainData(out: Float32Array): void {
    if (this.stale()) {
      out.fill(0);
      return;
    }
    out.set(this.wave.subarray(0, Math.min(out.length, FFT_SIZE)));
  }

  getByteFrequencyData(out: Uint8Array): void {
    if (!this.spectrumFresh) this.computeSpectrum();
    out.set(this.bytes.subarray(0, Math.min(out.length, this.bytes.length)));
  }

  private computeSpectrum(): void {
    const silent = this.stale();
    for (let i = 0; i < FFT_SIZE; i++) {
      this.re[i] = silent ? 0 : this.wave[i] * this.window[i];
      this.im[i] = 0;
    }
    fft(this.re, this.im);
    const scale = 255 / (MAX_DB - MIN_DB);
    for (let k = 0; k < FFT_SIZE / 2; k++) {
      const mag = Math.hypot(this.re[k], this.im[k]) / FFT_SIZE;
      const s = SMOOTHING * this.smoothed[k] + (1 - SMOOTHING) * mag;
      this.smoothed[k] = s;
      const db = s > 0 ? 20 * Math.log10(s) : -Infinity;
      this.bytes[k] = Math.max(0, Math.min(255, Math.floor(scale * (db - MIN_DB))));
    }
    // While silent, keep recomputing so the bars fall away instead of freezing.
    this.spectrumFresh = !silent;
  }
}

function readOffsetMs(): number | undefined {
  try {
    const v = Number(localStorage.getItem(VIZ_OFFSET_KEY));
    return Number.isFinite(v) && v !== 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

export function isNativeAnalyser(node: unknown): node is NativeAnalyser {
  return !!node && (node as { isNativeAnalyser?: boolean }).isNativeAnalyser === true;
}

let shared: NativeAnalyser | null = null;
/** The app-wide native analyser (one tap, however many visualizers are open). */
export function getNativeAnalyser(): NativeAnalyser {
  shared ??= new NativeAnalyser();
  return shared;
}
