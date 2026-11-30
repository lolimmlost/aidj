/**
 * Runs the sample-level kick detector (public/visualizer/kick-worklet.js) off the shared analyser
 * while a visualizer is open.
 *
 * Graph: analyser → kick-detector → silent gain → destination. The analyser is a leaf in the
 * player's graph (merge → analyser), and AnalyserNode passes its input through, so the detector
 * hears the mix of both decks without touching playback. The silent path keeps the browser pulling
 * the processor. Detaching disconnects only these nodes, never the analyser's other links.
 */

export interface KickWorkletMessage {
  kicks: number[];
  level: number;
  locked: boolean;
  bpm: number;
}

export interface KickWorklet {
  /** Sensitivity 0.25–2 (overall × kick, 1 = as tuned). */
  tune(sensitivity: number): void;
  detach(): void;
}

const MODULE_URL = '/visualizer/kick-worklet.js';
// addModule once per context
const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

export function kickWorkletSupported(ctx: BaseAudioContext): boolean {
  return typeof AudioWorkletNode !== 'undefined' && !!ctx.audioWorklet;
}

/**
 * Attach the detector. Resolves to null when the browser can't run it (no AudioWorklet, or the
 * module failed to load); the caller keeps the FFT kick then. If `cancelled()` turns true while
 * the module loads, nothing is connected.
 */
export async function attachKickWorklet(
  analyser: AnalyserNode,
  onMessage: (m: KickWorkletMessage) => void,
  sensitivity: number,
  cancelled: () => boolean,
): Promise<KickWorklet | null> {
  const ctx = analyser.context;
  if (!kickWorkletSupported(ctx)) return null;
  let p = loaded.get(ctx);
  if (!p) {
    p = ctx.audioWorklet.addModule(MODULE_URL);
    loaded.set(ctx, p);
    p.catch(() => loaded.delete(ctx));
  }
  try {
    await p;
  } catch (err) {
    console.warn('[VISUALIZER] kick worklet failed to load, using the FFT kick', err);
    return null;
  }
  if (cancelled()) return null;

  let node: AudioWorkletNode;
  try {
    node = new AudioWorkletNode(ctx, 'kick-detector', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  } catch (err) {
    console.warn('[VISUALIZER] kick worklet failed to start, using the FFT kick', err);
    return null;
  }
  const mute = ctx.createGain();
  mute.gain.value = 0;
  node.port.onmessage = (e: MessageEvent<KickWorkletMessage>) => onMessage(e.data);
  const tune = (s: number) => node.port.postMessage({ type: 'tune', sensitivity: s, useLock: true });
  tune(sensitivity);
  analyser.connect(node);
  node.connect(mute);
  mute.connect(ctx.destination);

  let attached = true;
  return {
    tune,
    detach() {
      if (!attached) return;
      attached = false;
      try {
        analyser.disconnect(node);
      } catch {
        // already gone with the context
      }
      node.disconnect();
      mute.disconnect();
      node.port.onmessage = null;
      node.port.close();
    },
  };
}
