// @vitest-environment jsdom
/**
 * What the sync hook tells the server and the other devices: every queue edit, music that
 * started before the socket was there, and what the iOS app's own player was already doing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
const socket = vi.hoisted(() => ({
  readyState: 0,
  sent: [] as Array<{ type: string; payload?: Record<string, unknown> }>,
  onOpen: undefined as (() => void) | undefined,
}));
vi.mock('../../utils/websocket', () => ({
  createReconnectingWebSocket: (_url: string, opts: { onOpen?: () => void }) => {
    socket.onOpen = opts.onOpen;
    return {
      get readyState() { return socket.readyState; },
      send: (m: string) => { socket.sent.push(JSON.parse(m)); },
      close: () => { socket.readyState = 3; },
      revive: () => {},
    };
  },
}));

import { useAudioStore } from '@/lib/stores/audio';
import type { Song } from '@/lib/types/song';
import { announcePlayback, handleIncomingMessage, usePlaybackSync } from '../usePlaybackSync';

const song = (id: string): Song => ({ id, url: `/api/navidrome/stream/${id}`, name: id, title: id, artist: 'A', albumId: '', duration: 200, track: 0 });
const OLD = '2026-12-01T00:00:00.000Z';
const open = () => act(() => { socket.readyState = 1; socket.onOpen?.(); });
const types = () => socket.sent.map((m) => m.type);
const queueOf = (m?: { payload?: Record<string, unknown> }) => (m?.payload?.queue as { id: string }[] | undefined)?.map((x) => x.id).join('');
let pushes: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.useFakeTimers();
  socket.readyState = 0;
  socket.sent = [];
  pushes = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (url === '/api/playback/state' && init?.method === 'POST') pushes.push(JSON.parse(init.body ?? '{}'));
    return { ok: false, json: async () => ({}) }; // no server state in these tests
  }));
  useAudioStore.setState({
    playlist: ['a', 'b', 'c'].map(song), currentSongIndex: 0, isPlaying: false, isShuffled: false, currentTime: 0,
    queueUpdatedAt: OLD, positionUpdatedAt: OLD, playStateUpdatedAt: OLD, remoteDevice: null,
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const start = () => {
  const hook = renderHook(() => usePlaybackSync());
  return hook.unmount;
};

describe('queue edits', () => {
  it('sends a new order, and another list of the same length', () => {
    const stop = start();
    open();
    socket.sent = [];
    act(() => useAudioStore.setState({ playlist: ['a', 'c', 'b'].map(song) }));
    expect(useAudioStore.getState().queueUpdatedAt > OLD).toBe(true);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(queueOf(socket.sent.at(-1))).toBe('acb');
    expect((pushes.at(-1)?.queue as { id: string }[]).map((x) => x.id).join('')).toBe('acb');
    act(() => useAudioStore.setState({ playlist: ['x', 'y', 'z'].map(song) }));
    act(() => { vi.advanceTimersByTime(2000); });
    expect(queueOf(socket.sent.at(-1))).toBe('xyz');
    stop();
  });

  it('sends nothing for position ticks, or for a queue that came from another device', () => {
    const stop = start();
    open();
    socket.sent = [];
    pushes = [];
    act(() => { useAudioStore.getState().setCurrentTime(5); useAudioStore.getState().setCurrentTime(6); });
    const at = new Date(Date.now() + 1000).toISOString();
    act(() => handleIncomingMessage({
      type: 'state',
      payload: { deviceId: 'mac', deviceName: 'Mac', isPlaying: true, queue: [{ id: 'q' }, { id: 'r' }], currentIndex: 1, currentPositionMs: 0, queueUpdatedAt: at, positionUpdatedAt: at, playStateUpdatedAt: at },
    }, 'phone'));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(useAudioStore.getState().playlist.map((x) => x.id)).toEqual(['q', 'r']);
    expect(useAudioStore.getState().queueUpdatedAt).toBe(at);
    expect([types(), pushes]).toEqual([[], []]);
    stop();
  });
});

it('sends a song change once, with the new song at its start', () => {
  const stop = start();
  open();
  act(() => { useAudioStore.getState().setIsPlaying(true); useAudioStore.getState().setCurrentTime(109); });
  socket.sent = [];
  pushes = [];
  act(() => useAudioStore.getState().nextSong(true));
  expect(types()).toEqual(['state_update']);
  expect(pushes).toHaveLength(1);
  expect(socket.sent[0].payload).toMatchObject({ currentIndex: 1, currentPositionMs: 0 });
  expect(pushes[0]).toMatchObject({ currentIndex: 1, currentPositionMs: 0 });
  stop();
});

describe('the position goes with the time it was true', () => {
  const edit = () => {
    act(() => useAudioStore.setState({ playlist: [...useAudioStore.getState().playlist, song('x')] }));
    act(() => { vi.advanceTimersByTime(2000); });
  };
  /** What the page sends as it closes. */
  const beacon = () => {
    const sent: string[] = [];
    vi.stubGlobal('Blob', class { constructor(parts: string[]) { sent.push(parts[0]); } });
    Object.defineProperty(navigator, 'sendBeacon', { value: () => true, configurable: true });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    return JSON.parse(sent[0]) as Record<string, unknown>;
  };

  it("paused: an edit, or the page closing, doesn't make an old place look new", () => {
    const stop = start();
    open();
    useAudioStore.setState({ currentTime: 60 });
    edit();
    expect(pushes.at(-1)).toMatchObject({ currentPositionMs: 60_000, positionUpdatedAt: OLD });
    expect(socket.sent.at(-1)?.payload).toMatchObject({ positionUpdatedAt: OLD });
    expect(useAudioStore.getState().positionUpdatedAt).toBe(OLD);
    expect(beacon()).toMatchObject({ currentPositionMs: 60_000, positionUpdatedAt: OLD });
    stop();
  });

  it("following another device: what we heard of its position stays as old as it is", () => {
    const stop = start();
    open();
    const heard = new Date(Date.now()).toISOString();
    act(() => handleIncomingMessage({
      type: 'state',
      payload: { deviceId: 'mac', isPlaying: true, queue: [{ id: 'q' }], currentIndex: 0, currentPositionMs: 9_000, queueUpdatedAt: heard, positionUpdatedAt: heard, playStateUpdatedAt: heard },
    }, 'phone'));
    act(() => { vi.advanceTimersByTime(60_000); });
    edit();
    expect(pushes.at(-1)).toMatchObject({ currentPositionMs: 9_000, positionUpdatedAt: heard });
    stop();
  });

  it('playing, or just paused or skipped: it is from now', () => {
    const stop = start();
    open();
    const now = () => new Date().toISOString();
    act(() => useAudioStore.getState().setIsPlaying(true));
    act(() => { vi.advanceTimersByTime(30_000); useAudioStore.getState().setCurrentTime(30); });
    edit();
    expect(pushes.at(-1)).toMatchObject({ currentPositionMs: 30_000, positionUpdatedAt: now() });
    expect(socket.sent.filter((m) => m.type === 'state_update').at(-1)?.payload).toMatchObject({ positionUpdatedAt: now() });
    act(() => { vi.advanceTimersByTime(30_000); useAudioStore.getState().setCurrentTime(60); });
    act(() => useAudioStore.getState().setIsPlaying(false));
    expect(pushes.at(-1)).toMatchObject({ isPlaying: false, currentPositionMs: 60_000, positionUpdatedAt: now() });
    act(() => { vi.advanceTimersByTime(5_000); });
    act(() => useAudioStore.getState().nextSong(true));
    expect(pushes.at(-1)).toMatchObject({ currentIndex: 1, currentPositionMs: 0, positionUpdatedAt: now() });
    stop();
  });
});

describe('music that started while the socket was down', () => {
  it('is told to the other devices once it opens, after the request that names this page', () => {
    const stop = start();
    act(() => useAudioStore.getState().setIsPlaying(true));
    expect(types()).toEqual([]);
    open();
    expect(types()).toEqual(['sync_request', 'state_update']);
    expect(socket.sent[1].payload).toMatchObject({ isPlaying: true });
    socket.sent = [];
    open(); // a reconnect with nothing missed
    expect(types()).toEqual(['sync_request']);
    stop();
  });

  it('is not repeated when it has been paused again since', () => {
    const stop = start();
    act(() => useAudioStore.getState().setIsPlaying(true));
    act(() => useAudioStore.getState().setIsPlaying(false));
    open();
    expect(types()).toEqual(['sync_request']);
    stop();
  });
});

describe('announcePlayback (what the iOS app was already playing)', () => {
  const started = '2026-12-21T23:26:18.000Z';
  const follow = () => useAudioStore.setState({
    playlist: ['x', 'y'].map(song), currentSongIndex: 1, isPlaying: true, queueUpdatedAt: started, playStateUpdatedAt: started,
  });

  it('keeps its own time stamps, and tells the server and the others at once', () => {
    const stop = start();
    open();
    socket.sent = [];
    pushes = [];
    act(() => announcePlayback(follow, { ask: true }));
    expect(useAudioStore.getState()).toMatchObject({ queueUpdatedAt: started, playStateUpdatedAt: started });
    expect(types()).toEqual(['state_update', 'sync_request']);
    expect(socket.sent[0].payload).toMatchObject({ isPlaying: true, currentIndex: 1, playStateUpdatedAt: started });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ isPlaying: true, playStateUpdatedAt: started });
    // The next change is an ordinary one again.
    act(() => useAudioStore.getState().setIsPlaying(false));
    expect(useAudioStore.getState().playStateUpdatedAt > OLD).toBe(true);
    expect(types().at(-1)).toBe('state_update');
    stop();
  });

  it('waits for the socket when that is not there yet', () => {
    act(() => announcePlayback(follow));
    const stop = start();
    open();
    expect(types()).toEqual(['sync_request', 'state_update']);
    expect(queueOf(socket.sent[1])).toBe('xy');
    stop();
  });

  it('the device that loses stops, and says once exactly where it was', () => {
    const stop = start();
    open();
    act(() => announcePlayback(follow));
    act(() => useAudioStore.getState().setCurrentTime(61.5));
    socket.sent = [];
    const newer = { type: 'state', payload: { deviceId: 'mac', isPlaying: true, queue: [{ id: 'x' }, { id: 'y' }], currentIndex: 1, currentPositionMs: 60_000, playStateUpdatedAt: '2026-12-21T23:30:00.000Z', queueUpdatedAt: OLD, positionUpdatedAt: OLD } };
    act(() => handleIncomingMessage(newer, 'phone'));
    act(() => handleIncomingMessage(newer, 'phone'));
    expect(useAudioStore.getState().isPlaying).toBe(false);
    expect(types()).toEqual(['state_update']);
    expect(socket.sent[0].payload).toMatchObject({ isPlaying: false, handoff: { songId: 'y', positionMs: 61_500, targetDeviceId: 'mac' } });
    stop();
  });

  it('then loses to a device whose play is newer, and wins from an older one', () => {
    const stop = start();
    open();
    const other = (playedAt: string) => handleIncomingMessage({
      type: 'state', payload: { deviceId: 'mac', isPlaying: true, queue: [], currentIndex: 0, playStateUpdatedAt: playedAt, queueUpdatedAt: OLD, positionUpdatedAt: OLD },
    }, 'phone');
    act(() => announcePlayback(follow));
    act(() => other('2026-12-21T23:00:00.000Z'));
    expect(useAudioStore.getState().isPlaying).toBe(true);
    act(() => other('2026-12-21T23:30:00.000Z'));
    expect(useAudioStore.getState().isPlaying).toBe(false);
    stop();
  });
});
