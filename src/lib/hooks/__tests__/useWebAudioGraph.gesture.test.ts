// @vitest-environment jsdom
/**
 * #583: after a transfer, a remote skip's canplay created the Web Audio graph
 * with no user gesture. iOS made the context 'suspended' and
 * createMediaElementSource moved the deck into it: ~10 s of silent playback.
 * Without a live gesture the graph is now only built on a running context.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAudioStore } from '@/lib/stores/audio';
import { releaseAudio } from '@/lib/utils/audio-owner';
import { hasTransientUserActivation, useWebAudioGraph } from '../useWebAudioGraph';

const param = () => ({
  value: 1,
  setValueAtTime: vi.fn(),
  cancelScheduledValues: vi.fn(),
  linearRampToValueAtTime: vi.fn(),
  exponentialRampToValueAtTime: vi.fn(),
});

let initialState: AudioContextState = 'running';
const contexts: FakeAudioContext[] = [];

class FakeAudioContext {
  state: AudioContextState = initialState;
  sampleRate = 48000;
  currentTime = 0;
  destination = {};
  resume = vi.fn(async () => {});
  close = vi.fn(async () => { this.state = 'closed'; });
  createMediaElementSource = vi.fn(() => ({ connect: vi.fn() }));
  constructor() { contexts.push(this); }
  addEventListener() {}
  removeEventListener() {}
  createGain() { return { gain: param(), connect: vi.fn(), disconnect: vi.fn() }; }
  createAnalyser() { return { fftSize: 0, smoothingTimeConstant: 0, connect: vi.fn(), disconnect: vi.fn() }; }
  createOscillator() { return { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }; }
}

const deck = () => ({ src: '', paused: false, currentTime: 0, volume: 0.6, playbackRate: 1 }) as unknown as HTMLAudioElement;

function setUserActivation(value: { isActive: boolean } | undefined) {
  Object.defineProperty(navigator, 'userActivation', { value, configurable: true });
}

function init() {
  const { result } = renderHook(() => useWebAudioGraph());
  const a = deck();
  const b = deck();
  let created = false;
  act(() => { created = result.current.initializeGraph(a, b); });
  return { result, created, a, b };
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', FakeAudioContext);
  contexts.length = 0;
  initialState = 'running';
  releaseAudio();
  useAudioStore.setState({ isPlaying: true, _userPauseAt: 0, _lastAudioContextInterrupt: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setUserActivation(undefined);
});

describe('Web Audio graph needs a gesture (#583)', () => {
  it('no gesture and a context that would start suspended: no graph, the decks stay on their elements', async () => {
    setUserActivation({ isActive: false });
    initialState = 'suspended';
    const { result, created, a } = init();
    expect(created).toBe(false);
    expect(result.current.isInitialized).toBe(false);
    expect(contexts[0].createMediaElementSource).not.toHaveBeenCalled();
    expect(result.current.audioContextRef.current).toBeNull();
    expect(a.volume).toBe(0.6); // the element still carries the volume
    await Promise.resolve();
    await Promise.resolve();
    expect(contexts[0].close).toHaveBeenCalled();
  });

  it('a later tap can still create it', () => {
    setUserActivation({ isActive: false });
    initialState = 'suspended';
    const { result } = init();
    setUserActivation({ isActive: true });
    let created = false;
    act(() => { created = result.current.initializeGraph(deck(), deck()); });
    expect(created).toBe(true);
    expect(result.current.isInitialized).toBe(true);
    expect(contexts[1].createMediaElementSource).toHaveBeenCalledTimes(2);
  });

  it('inside a gesture the graph is built even if the context starts suspended', () => {
    setUserActivation({ isActive: true });
    initialState = 'suspended';
    const { created } = init();
    expect(created).toBe(true);
    expect(contexts[0].createMediaElementSource).toHaveBeenCalledTimes(2);
  });

  it('desktop: no gesture but the context runs (page already used): graph built as before', () => {
    setUserActivation({ isActive: false });
    initialState = 'running';
    const { created } = init();
    expect(created).toBe(true);
  });

  it('browsers without navigator.userActivation keep the old behaviour', () => {
    setUserActivation(undefined);
    initialState = 'suspended';
    expect(hasTransientUserActivation()).toBe(true);
    const { created } = init();
    expect(created).toBe(true);
  });
});
