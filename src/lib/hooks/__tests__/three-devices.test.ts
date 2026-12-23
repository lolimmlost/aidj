// @vitest-environment jsdom
/**
 * Three copies of the app (store and sync hook) joined by the server's real relay: who has the music,
 * as the ones that don't play show it. Found on 2026-12-22 by comparing with the iOS app's rules.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const song = (id: string) => ({ id, name: id, title: id, artist: 'A', albumId: '', duration: 200, track: 0 });
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
type End = EventEmitter & { readyState: number; terminate: () => void };
let sockets: Array<{ device: string; dead: boolean; server: End }>;
let connect: (ws: unknown) => void;
let saved: Record<string, unknown>;

/** A browser socket of `device`. `dead`: says it is open and delivers nothing; the server finds out by itself. */
function socketClass(device: string) {
  return class {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    device = device; dead = false; readyState = 0;
    onopen?: () => void; onclose?: (e: { code: number }) => void; onmessage?: (e: { data: string }) => void; onerror?: () => void;
    server: End = Object.assign(new EventEmitter(), {
      readyState: 1, close: () => {}, terminate: () => { this.server.readyState = 3; this.server.emit('close'); },
      send: (data: string) => { if (!this.dead) queueMicrotask(() => this.onmessage?.({ data })); },
    });
    constructor() { sockets.push(this); queueMicrotask(async () => { connect(this.server); await flush(5); this.readyState = 1; this.onopen?.(); }); }
    send(d: string) { if (!this.dead) this.server.emit('message', Buffer.from(d)); }
    close() { this.readyState = 3; if (!this.dead) { this.server.readyState = 3; this.server.emit('close'); } }
  };
}

async function boot(device: string, name: string) {
  vi.resetModules();
  const info = { deviceId: device, deviceName: name, deviceType: 'x' };
  for (const path of ['@/lib/utils/device', '../../utils/device']) vi.doMock(path, () => ({ getDeviceInfo: () => info, getDeviceId: () => device }));
  vi.doMock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
  vi.stubGlobal('WebSocket', socketClass(device));
  const { renderHook } = await import('@testing-library/react');
  const { useAudioStore } = await import('@/lib/stores/audio');
  const s = await import('../usePlaybackSync');
  const hook = renderHook(() => s.usePlaybackSync());
  await flush();
  const S = () => useAudioStore.getState();
  return { store: useAudioStore, hook, S, shows: () => (S().isPlaying ? 'itself' : S().remoteDevice?.isPlaying ? S().remoteDevice?.deviceName : null) };
}
let apps: Array<Awaited<ReturnType<typeof boot>>> = [];
const pass = async (sec: number) => {
  for (let i = 0; i < sec * 4; i++) { await vi.advanceTimersByTimeAsync(250); for (const a of apps) if (a.S().isPlaying) a.S().setCurrentTime(a.S().currentTime + 0.25); }
  await flush();
};
async function computerPlays(...others: Array<[string, string]>) {
  const pc = await boot('pc', 'Computer');
  apps = [pc];
  pc.store.setState({ playlist: ['s1', 's2', 's3'].map(song) as never, currentSongIndex: 0 });
  pc.S().setIsPlaying(true);
  await pass(1);
  for (const [id, name] of others) { apps.push(await boot(id, name)); await flush(80); }
  await pass(19);
  return apps;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(Date.parse('2026-12-22T20:00:00Z'));
  sockets = []; apps = [];
  const then = '2026-12-22T19:00:00.000Z';
  saved = { queue: [], originalQueue: [], currentIndex: 0, currentPositionMs: 0, isPlaying: false, volume: 0.5, isShuffled: false, activeDevice: { id: null, name: null, type: null }, queueUpdatedAt: then, positionUpdatedAt: then, playStateUpdatedAt: then, updatedAt: then };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (!String(url).startsWith('/api/playback/state')) return { ok: true, json: async () => ({}) };
    if (init?.method === 'POST') { // as src/routes/api/playback/state.ts merges it
      const b = JSON.parse(init.body ?? '{}');
      const later = (field: string) => b[field] >= (saved[field] as string);
      if (later('queueUpdatedAt')) Object.assign(saved, { queue: b.queue, currentIndex: b.currentIndex, queueUpdatedAt: b.queueUpdatedAt });
      if (later('positionUpdatedAt')) Object.assign(saved, { currentPositionMs: b.currentPositionMs, positionUpdatedAt: b.positionUpdatedAt });
      if (later('playStateUpdatedAt')) Object.assign(saved, { isPlaying: b.isPlaying, playStateUpdatedAt: b.playStateUpdatedAt, ...(b.isPlaying ? { activeDevice: { id: b.deviceId, name: b.deviceName, type: null } } : {}) });
    }
    const answer = structuredClone(saved);
    return { ok: true, json: async () => answer };
  }));
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
  const { setupPlaybackWebSocket } = await vi.importActual<typeof import('../../services/playback-websocket')>('../../services/playback-websocket');
  const wss = Object.assign(new EventEmitter(), { clients: new Set<unknown>() });
  setupPlaybackWebSocket(wss as never, async () => 'u1', async (_user, id) => { // as ws-playback-ops.ts
    if ((saved.activeDevice as { id: string }).id !== id) return { cleared: false, playStateUpdatedAt: null };
    const now = new Date().toISOString();
    Object.assign(saved, { isPlaying: false, activeDevice: { id: null, name: null, type: null }, playStateUpdatedAt: now, updatedAt: now });
    return { cleared: true, playStateUpdatedAt: now };
  });
  connect = (ws) => { wss.clients.add(ws); (ws as End).on('close', () => wss.clients.delete(ws)); wss.emit('connection', ws, {}); };
});
afterEach(() => { apps.forEach((a) => a.hook.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('the last word of the device that stops does not hide the one that took over', async () => {
  const [pc, phone, tablet] = await computerPlays(['phone', 'Phone'], ['tablet', 'Tablet']);
  expect([phone.shows(), tablet.shows()]).toEqual(['Computer', 'Computer']);
  phone.S().setIsPlaying(true); await flush(200); // Play here
  expect([pc.shows(), phone.shows(), tablet.shows()]).toEqual(['Phone', 'itself', 'Phone']);
  await pass(30);
  tablet.S().setIsPlaying(true); await flush(200);
  expect(Math.abs(tablet.S().currentTime - 50)).toBeLessThan(2); // not at 0:20, where the computer stopped
  expect([pc.shows(), phone.shows(), tablet.shows()]).toEqual(['Tablet', 'Tablet', 'itself']);
});

it('an old connection of the device that plays times out: it is still the one that plays', async () => {
  const [pc, phone] = await computerPlays(['phone', 'Phone']);
  sockets.filter((x) => x.device === 'pc').at(-1)!.dead = true; // Wi-Fi to cable: a new one is made, the server drops the old one
  await pass(100);
  expect([pc.shows(), phone.shows()]).toEqual(['itself', 'Computer']);
  pc.S().nextSong(); await flush(200);
  expect(saved).toMatchObject({ isPlaying: true, activeDevice: { id: 'pc' } });
  await pass(10);
  phone.S().setIsPlaying(true); await flush(200);
  expect([pc.shows(), phone.shows()]).toEqual(['Phone', 'itself']);
  expect(Math.abs(phone.S().currentTime - 10)).toBeLessThan(2);
});

// 2026-12-22 16:54, live: a call came in and the phone's connection closed. After the call it played on,
// and connected again with a play that was older than the server's "nobody plays".
it('the device that plays is dropped, and only later connects again: it is still the one that plays', async () => {
  const [pc, phone] = await computerPlays(['phone', 'Phone']);
  const line = sockets.filter((x) => x.device === 'pc').at(-1)!;
  line.dead = true;
  line.server.terminate();
  await flush(80);
  expect(phone.shows()).toBe(null);
  expect(saved).toMatchObject({ isPlaying: false, activeDevice: { id: null } });
  await pass(90); // it finds out that nothing comes any more, and connects again
  expect([pc.shows(), phone.shows()]).toEqual(['itself', 'Computer']);
  expect(saved).toMatchObject({ isPlaying: true, activeDevice: { id: 'pc' } });
  // One that opens now hears it from the server too, and Play there goes on at the right place.
  const tablet = await boot('tablet', 'Tablet');
  apps.push(tablet);
  await flush(80);
  expect(tablet.shows()).toBe('Computer');
});

it('dropped, and another device plays by the time it connects again: that one keeps the music', async () => {
  const [pc, phone] = await computerPlays(['phone', 'Phone']);
  const line = sockets.filter((x) => x.device === 'pc').at(-1)!;
  line.dead = true;
  line.server.terminate();
  await pass(5);
  phone.S().setIsPlaying(true);
  await pass(90);
  expect([pc.shows(), phone.shows()]).toEqual(['Phone', 'itself']);
  expect(saved).toMatchObject({ isPlaying: true, activeDevice: { id: 'phone' } });
});
