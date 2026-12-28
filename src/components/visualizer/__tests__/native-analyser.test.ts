import { beforeEach, describe, expect, it, vi } from 'vitest';

const { setVisualizer, addListener, remove } = vi.hoisted(() => {
  const remove = vi.fn(async () => {});
  return {
    remove,
    setVisualizer: vi.fn(async () => {}),
    addListener: vi.fn(async () => ({ remove })),
  };
});
vi.mock('@/lib/mobile/native-audio', () => ({ NativeAudio: { setVisualizer, addListener } }));

import { NativeAnalyser, isNativeAnalyser } from '../native-analyser';

/** Int16 LE base64, like NativeVisualizer.swift sends. */
function encode(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((s, i) => view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, s)) * 32767), true));
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

function sine(hz: number, sr: number, amp = 0.5): Float32Array {
  const out = new Float32Array(2048);
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return out;
}

describe('NativeAnalyser', () => {
  beforeEach(() => vi.clearAllMocks());

  it('decodes a frame into the waveform', () => {
    const a = new NativeAnalyser();
    const src = sine(440, 48000);
    a.onFrame(48000, encode(src));
    const out = new Float32Array(1024);
    a.getFloatTimeDomainData(out);
    for (let i = 0; i < out.length; i += 97) expect(out[i]).toBeCloseTo(src[i], 3);
    expect(a.context.sampleRate).toBe(48000);
    expect(isNativeAnalyser(a)).toBe(true);
    expect(isNativeAnalyser({})).toBe(false);
  });

  it('puts a tone in the right spectrum bin', () => {
    const a = new NativeAnalyser();
    a.onFrame(44100, encode(sine(1000, 44100)));
    const bins = new Uint8Array(a.frequencyBinCount);
    a.getByteFrequencyData(bins);
    const peak = bins.indexOf(Math.max(...bins));
    expect(Math.abs(peak - 1000 / (44100 / 2048))).toBeLessThan(2);
    expect(bins[peak]).toBeGreaterThan(150);
    expect(bins[600]).toBeLessThan(60);
  });

  it('reads silence when frames stop coming', () => {
    const a = new NativeAnalyser();
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    a.onFrame(44100, encode(sine(200, 44100)));
    now.mockReturnValue(1500);
    const out = new Float32Array(2048);
    a.getFloatTimeDomainData(out);
    expect(Math.max(...out.map(Math.abs))).toBe(0);
    now.mockRestore();
  });

  it('turns the native tap on for the first user and off after the last', () => {
    const a = new NativeAnalyser();
    a.start();
    a.start();
    expect(setVisualizer).toHaveBeenCalledTimes(1);
    expect(setVisualizer).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
    a.stop();
    expect(setVisualizer).toHaveBeenCalledTimes(1);
    a.stop();
    a.stop(); // extra stop is harmless
    expect(setVisualizer).toHaveBeenCalledTimes(2);
    expect(setVisualizer).toHaveBeenLastCalledWith({ enabled: false });
    expect(addListener).toHaveBeenCalledTimes(1);
  });

  it('removes its frame listener once the last user stops', async () => {
    const a = new NativeAnalyser();
    a.start();
    await Promise.resolve(); // the listener handle arrives asynchronously
    a.stop();
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
  });
});
