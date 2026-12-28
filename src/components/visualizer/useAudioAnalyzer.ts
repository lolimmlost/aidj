import { useEffect, useRef, useCallback, useState } from 'react';
import type { AudioData } from './types';
import { BandTracker } from './bands';
import { attachKickWorklet, type KickWorklet } from './kick-worklet-node';
import { isNativeAnalyser } from './native-analyser';

interface UseAudioAnalyzerOptions {
  fftSize?: number;
  smoothingTimeConstant?: number;
  sensitivity?: number;
}

interface UseAudioAnalyzerReturn {
  audioData: AudioData;
  isActive: boolean;
  connectAnalyser: (analyserNode: AnalyserNode) => void;
  disconnect: () => void;
}

const DEFAULT_AUDIO_DATA: AudioData = {
  frequencyData: new Uint8Array(0),
  waveformData: new Float32Array(0),
  bars: [],
  bass: 0,
  mid: 0,
  treble: 0,
  volume: 0,
  peak: 0,
  isBeat: false,
};

/**
 * Audio analyzer that reads from an external AnalyserNode (provided by useWebAudioGraph).
 *
 * No longer creates its own AudioContext or MediaElementSourceNode.
 * The shared AnalyserNode sees mixed audio from both decks during crossfade,
 * giving better visualization than the old single-deck approach.
 */
export function useAudioAnalyzer(options: UseAudioAnalyzerOptions = {}): UseAudioAnalyzerReturn {
  const {
    sensitivity = 1.0,
  } = options;

  const [isActive, setIsActive] = useState(false);
  const [audioData, setAudioData] = useState<AudioData>(DEFAULT_AUDIO_DATA);

  const analyserRef = useRef<AnalyserNode | null>(null);
  const animationFrameRef = useRef<number | null>(null);

  // Beat detection state
  const lastPeakRef = useRef(0);
  const beatThresholdRef = useRef(0.15);
  const beatDecayRef = useRef(0.95);
  const beatCooldownRef = useRef(0);

  // Band split: its own FFT over the full, unsmoothed waveform (bands.ts)
  const bandTrackerRef = useRef<BandTracker>(new BandTracker());
  const bandWaveRef = useRef<Float32Array<ArrayBuffer> | null>(null);

  // The settings' Sensitivity also scales how easily the bands hit (bands.ts tuning, 1 = as tuned)
  // The sample-level kick detector (kick-worklet-node.ts), while connected; null = FFT kick
  const kickWorkletRef = useRef<KickWorklet | null>(null);
  const kickGenRef = useRef(0);
  const kickSens = () => {
    const t = bandTrackerRef.current.getTuning();
    return t.master * t.bands.kick.sensitivity;
  };

  useEffect(() => {
    bandTrackerRef.current.configure({ master: sensitivity });
    kickWorkletRef.current?.tune(kickSens());
  }, [sensitivity]);

  const stopKickWorklet = useCallback(() => {
    kickGenRef.current++;
    kickWorkletRef.current?.detach();
    kickWorkletRef.current = null;
    bandTrackerRef.current.useExternalKick(false);
  }, []);

  const startKickWorklet = useCallback((analyserNode: AnalyserNode) => {
    stopKickWorklet();
    const gen = kickGenRef.current;
    const tracker = bandTrackerRef.current;
    void attachKickWorklet(
      analyserNode,
      (m) => {
        if (m.kicks.length) tracker.externalKick();
      },
      kickSens(),
      () => gen !== kickGenRef.current,
    ).then((w) => {
      if (!w) return;
      if (gen !== kickGenRef.current) {
        w.detach();
        return;
      }
      kickWorkletRef.current = w;
      tracker.useExternalKick(true);
    });
  }, [stopKickWorklet]);
  const lastFrameAtRef = useRef(0);
  const lastBandsRef = useRef<ReturnType<BandTracker['process']> | null>(null);
  const lastNativeFrameRef = useRef(-1);

  // Reusable buffers to avoid GC pressure
  const frequencyDataRef = useRef<Uint8Array | null>(null);
  const waveformDataRef = useRef<Float32Array | null>(null);
  const smoothedBarsRef = useRef<number[]>([]);
  const barsOutputRef = useRef<number[]>([]); // Reusable output array

  // Pre-calculated bin mappings (computed once per buffer size)
  const binMappingRef = useRef<{ start: number; end: number; count: number }[]>([]);
  const lastBufferLengthRef = useRef<number>(0);

  // Reusable audio data object to avoid object creation
  const audioDataObjRef = useRef<AudioData>({
    frequencyData: new Uint8Array(0),
    waveformData: new Float32Array(0),
    bars: [],
    bass: 0,
    mid: 0,
    treble: 0,
    volume: 0,
    peak: 0,
    isBeat: false,
  });


  const analyze = useCallback(() => {
    if (!analyserRef.current) return;

    const analyser = analyserRef.current;
    const bufferLength = analyser.frequencyBinCount;

    // Initialize or resize buffers if needed
    if (!frequencyDataRef.current || frequencyDataRef.current.length !== bufferLength) {
      frequencyDataRef.current = new Uint8Array(bufferLength);
      waveformDataRef.current = new Float32Array(bufferLength);
    }

    const frequencyData = frequencyDataRef.current;
    const waveformData = waveformDataRef.current!;

    analyser.getByteFrequencyData(frequencyData);
    analyser.getFloatTimeDomainData(waveformData);

    // The whole fftSize window for the band split (waveformData holds only the first half)
    if (!bandWaveRef.current || bandWaveRef.current.length !== analyser.fftSize) {
      bandWaveRef.current = new Float32Array(analyser.fftSize);
    }
    analyser.getFloatTimeDomainData(bandWaveRef.current);
    const now = performance.now();
    // iOS app: native frames (~60/s) don't line up with animation frames. Run the band split only
    // on a new frame, or a repeated window would read as "no change" and blur the hits.
    const native = isNativeAnalyser(analyser) ? analyser : null;
    let bands = lastBandsRef.current;
    if (!native || !native.fresh() || native.frames !== lastNativeFrameRef.current || !bands) {
      const dt = lastFrameAtRef.current ? (now - lastFrameAtRef.current) / 1000 : 1 / 60;
      lastFrameAtRef.current = now;
      bands = bandTrackerRef.current.process(bandWaveRef.current, analyser.context.sampleRate, dt);
      lastBandsRef.current = bands;
      if (native) lastNativeFrameRef.current = native.frames;
    }

    // Pre-calculate bin mappings if buffer size changed
    const numBars = 64;
    if (lastBufferLengthRef.current !== bufferLength) {
      binMappingRef.current = [];
      for (let i = 0; i < numBars; i++) {
        const lowFreq = Math.pow(i / numBars, 2) * bufferLength;
        const highFreq = Math.pow((i + 1) / numBars, 2) * bufferLength;
        const start = Math.floor(lowFreq);
        const end = Math.min(Math.floor(highFreq), bufferLength - 1);
        binMappingRef.current.push({ start, end, count: Math.max(1, end - start) });
      }
      smoothedBarsRef.current = new Array(numBars).fill(0);
      barsOutputRef.current = new Array(numBars).fill(0);
      lastBufferLengthRef.current = bufferLength;
    }

    const binMapping = binMappingRef.current;
    const smoothedBars = smoothedBarsRef.current;
    const barsOutput = barsOutputRef.current;

    // Calculate frequency bars using pre-computed mappings
    for (let i = 0; i < numBars; i++) {
      const { start, end, count } = binMapping[i];
      let sum = 0;
      for (let j = start; j <= end; j++) {
        sum += frequencyData[j];
      }

      const rawValue = Math.min(1, (sum / count / 255) * sensitivity * 1.5);
      const smoothing = rawValue > smoothedBars[i] ? 0.3 : 0.85;
      smoothedBars[i] = smoothedBars[i] * smoothing + rawValue * (1 - smoothing);
      barsOutput[i] = smoothedBars[i];
    }

    // Single pass: calculate bass, mid, treble, and volume together
    const bassEnd = Math.floor(bufferLength * 0.1);
    const midEnd = Math.floor(bufferLength * 0.5);

    let bassSum = 0;
    let midSum = 0;
    let trebleSum = 0;
    let sumSquares = 0;

    // Combine all frequency sums in one loop (sample every 2nd for waveform to save time)
    for (let i = 0; i < bufferLength; i++) {
      const freq = frequencyData[i];
      if (i < bassEnd) {
        bassSum += freq;
      } else if (i < midEnd) {
        midSum += freq;
      } else {
        trebleSum += freq;
      }

      // Sample waveform every other point for volume calculation
      if ((i & 1) === 0) {
        const w = waveformData[i];
        sumSquares += w * w;
      }
    }

    const bass = Math.min(1, (bassSum / bassEnd / 255) * sensitivity);
    const mid = Math.min(1, (midSum / (midEnd - bassEnd) / 255) * sensitivity);
    const treble = Math.min(1, (trebleSum / (bufferLength - midEnd) / 255) * sensitivity);
    const volume = Math.min(1, Math.sqrt(sumSquares / (bufferLength / 2)) * 2 * sensitivity);

    // Beat detection with cooldown
    const currentPeak = Math.max(bass * 1.5, volume);
    beatCooldownRef.current = Math.max(0, beatCooldownRef.current - 1);

    const isBeat =
      beatCooldownRef.current === 0 &&
      currentPeak > lastPeakRef.current + beatThresholdRef.current &&
      currentPeak > 0.2;

    if (isBeat) {
      beatCooldownRef.current = 8;
    }

    lastPeakRef.current = Math.max(currentPeak, lastPeakRef.current * beatDecayRef.current);

    // Update reusable object instead of creating new one
    const audioDataObj = audioDataObjRef.current;
    audioDataObj.frequencyData = frequencyData;
    audioDataObj.waveformData = waveformData;
    audioDataObj.bars = barsOutput;
    audioDataObj.bass = bass;
    audioDataObj.mid = mid;
    audioDataObj.treble = treble;
    audioDataObj.volume = volume;
    audioDataObj.peak = currentPeak;
    audioDataObj.isBeat = isBeat;
    audioDataObj.bands = bands;

    setAudioData(audioDataObj);

    // eslint-disable-next-line react-hooks/immutability
    animationFrameRef.current = requestAnimationFrame(analyze);
  }, [sensitivity]);

  /**
   * Connect to an external AnalyserNode (from useWebAudioGraph).
   * No AudioContext creation — just stores the ref and starts the rAF loop.
   */
  const connectAnalyser = useCallback((analyserNode: AnalyserNode) => {
    // Clean up existing animation frame
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }

    if (isNativeAnalyser(analyserRef.current)) analyserRef.current.stop();
    if (isNativeAnalyser(analyserNode)) {
      // iOS app: frames come from the native tap; the FFT kick in bands.ts does the kicks.
      stopKickWorklet();
      analyserNode.start();
    } else {
      startKickWorklet(analyserNode);
    }
    analyserRef.current = analyserNode;
    setIsActive(true);

    // Start analysis loop
    animationFrameRef.current = requestAnimationFrame(analyze);
  }, [analyze, startKickWorklet]);

  const disconnect = useCallback(() => {
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    stopKickWorklet();
    if (isNativeAnalyser(analyserRef.current)) analyserRef.current.stop();
    analyserRef.current = null;
    setIsActive(false);
    setAudioData(DEFAULT_AUDIO_DATA);
  }, [stopKickWorklet]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      stopKickWorklet();
      if (isNativeAnalyser(analyserRef.current)) analyserRef.current.stop();
      analyserRef.current = null;
    };
  }, [stopKickWorklet]);

  return {
    audioData,
    isActive,
    connectAnalyser,
    disconnect,
  };
}
