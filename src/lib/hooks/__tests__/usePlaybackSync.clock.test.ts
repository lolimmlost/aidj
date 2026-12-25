// @vitest-environment jsdom
/** A computer whose clock is minutes off: its edits and plays count as if it were right. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
const socket = vi.hoisted(() => ({ sent: [] as Array<{ type: string; payload?: Record<string, unknown> }> }));
vi.mock('../../utils/websocket', () => ({
  createReconnectingWebSocket: () => ({ readyState: 1, send: (m: string) => { socket.sent.push(JSON.parse(m)); }, close: () => {}, revive: () => {} }),
}));
import { useAudioStore } from '@/lib/stores/audio';
import { usePlaybackSync } from '../usePlaybackSync';

const REAL = Date.parse('2026-12-22T04:00:00.000Z'); // on the server
const MIN = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const song = (id: string) => ({ id, url: '', name: id, title: id, artist: 'A', albumId: '', duration: 200, track: 0 });
const store = () => useAudioStore.getState();
const lastSaid = () => socket.sent.filter((m) => m.type === 'state_update').at(-1)?.payload;

/** The server's clock goes on with the test's. */
let skew = 0;
let row: Record<string, unknown> | null = null;
async function open(by: number) {
  skew = by;
  vi.setSystemTime(REAL + by);
  const hook = renderHook(() => usePlaybackSync());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return hook;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  socket.sent = [];
  row = null;
  useAudioStore.setState({ playlist: ['a', 'b'].map(song), currentSongIndex: 0, isPlaying: false, remoteDevice: null, queueUpdatedAt: '', playStateUpdatedAt: '', positionUpdatedAt: '' });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/playback/devices'
    ? { ok: true, json: async () => ({ device: { lastSeenAt: iso(Date.now() - skew) } }) }
    : { ok: row !== null, json: async () => row })));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([-5 * MIN, 0, 5 * MIN])('%i ms off: stamps are in the server\'s time', async (by) => {
  const hook = await open(by);
  act(() => store().setIsPlaying(true));
  expect(lastSaid()).toMatchObject({ playStateUpdatedAt: iso(REAL), positionUpdatedAt: iso(REAL) });
  // What the server kept a minute ago is a minute old, whatever this clock says.
  act(() => store().setIsPlaying(false));
  act(() => store().applyServerState({ queue: ['a', 'b'].map(song), originalQueue: [], currentIndex: 0, currentPositionMs: 0, isPlaying: true, volume: 0.5, isShuffled: false,
    activeDevice: { id: 'phone', name: 'iPhone', type: 'mobile' }, queueUpdatedAt: iso(REAL - MIN), positionUpdatedAt: iso(REAL - MIN), playStateUpdatedAt: iso(REAL - MIN), updatedAt: iso(REAL - MIN) } as never));
  expect(store().remoteDevice?.updatedAt).toBe(REAL + by - MIN);
  hook.unmount();
});

it('the computer puts its clock right while the page is open: no longer corrected', async () => {
  const hook = await open(5 * MIN);
  skew = 0;
  vi.setSystemTime(REAL + MIN);
  await act(async () => { await vi.advanceTimersByTimeAsync(2 * MIN); });
  act(() => store().setIsPlaying(true));
  expect(lastSaid()).toMatchObject({ playStateUpdatedAt: iso(REAL + 3 * MIN) });
  hook.unmount();
});

it('taken over from a device whose clock runs ahead: the pause and the next edit still count', async () => {
  const hook = await open(0);
  const ahead = REAL + 5 * MIN;
  act(() => useAudioStore.setState({ queueUpdatedAt: iso(ahead), remoteDevice: { deviceId: 'pc', deviceName: 'PC', isPlaying: true, playStateUpdatedAt: iso(ahead) } }));
  act(() => store().setIsPlaying(true));
  expect(lastSaid()).toMatchObject({ isPlaying: true, playStateUpdatedAt: iso(ahead + 1) });
  act(() => store().setIsPlaying(false));
  expect(lastSaid()).toMatchObject({ isPlaying: false, playStateUpdatedAt: iso(ahead + 2) });
  act(() => store().removeFromQueue(1));
  expect(store().queueUpdatedAt).toBe(iso(ahead + 1));
  hook.unmount();
});
