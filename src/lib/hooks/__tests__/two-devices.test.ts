// @vitest-environment jsdom
/**
 * Two whole copies of the app (store and sync hook) joined by the server's real relay, and a small
 * server for the saved state. Replays 2026-12-21 19:56: Play here on the phone while its connection
 * was gone. The computer was never told and played on, and the phone started at the wrong place.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const sync = (id: string) => ({ id, name: id, title: id, artist: 'A', albumId: '', duration: 200, track: 0 });
type Mode = 'up' | 'down' | 'dead';
let net: Record<string, Mode>;
let log: string[];
let dbState: Record<string, unknown>;
let connect: (ws: unknown, req: unknown) => Promise<void> | void;
/** How long the server takes to look up a socket's session. */
const lookupMs = 40;
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

/** A browser socket of `device`, with its other end in the relay. 'dead': says OPEN, delivers nothing. */
function socketClass(device: string) {
  return class FakeWS {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    dead = false; readyState = 0; onopen?: () => void; onclose?: (e: { code: number }) => void; onmessage?: (e: { data: string }) => void; onerror?: () => void;
    server = Object.assign(new EventEmitter(), { readyState: 1, send: (d: string) => { if (net[device] === 'up' && !this.dead) { log.push(`-> ${device} ${JSON.parse(d).type}`); queueMicrotask(() => this.onmessage?.({ data: d })); } }, close: () => {}, terminate: () => {} });
    constructor() {
      all.push([device, this]);
      queueMicrotask(async () => {
        if (net[device] !== 'up') { this.readyState = 3; this.onclose?.({ code: 1006 }); return; }
        void connect(this.server, {}); await flush(3); this.readyState = 1; this.onopen?.(); // open before the server knows whose it is
      });
    }
    send(d: string) { if (net[device] === 'up' && !this.dead) { const m = JSON.parse(d); if (m.type !== 'heartbeat') log.push(`${device} ${m.type}${m.payload ? ` playing=${m.payload.isPlaying}` : ''}`); this.server.emit('message', Buffer.from(d)); } }
    close() { this.readyState = 3; this.server.readyState = 3; this.server.emit('close'); }
    drop() { this.readyState = 3; this.server.readyState = 3; this.server.emit('close'); this.onclose?.({ code: 1006 }); }
  };
}
let all: Array<[string, { drop: () => void; dead: boolean; readyState: number }]> = [];

async function boot(device: string, name: string) {
  vi.resetModules();
  vi.doMock('@/lib/utils/device', () => ({ getDeviceInfo: () => ({ deviceId: device, deviceName: name, deviceType: 'x' }), getDeviceId: () => device }));
  vi.doMock('../../utils/device', () => ({ getDeviceInfo: () => ({ deviceId: device, deviceName: name, deviceType: 'x' }), getDeviceId: () => device }));
  vi.doMock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
  vi.stubGlobal('WebSocket', socketClass(device));
  const { renderHook } = await import('@testing-library/react');
  const { useAudioStore } = await import('@/lib/stores/audio');
  const s = await import('../usePlaybackSync');
  const hook = renderHook(() => s.usePlaybackSync());
  await flush();
  return { store: useAudioStore, hook, revive: s.reviveSync, S: () => useAudioStore.getState() };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(Date.parse('2026-12-22T03:55:00Z'));
  net = { pc: 'up', phone: 'up' }; log = []; all = [];
  const t0 = '2026-12-22T03:00:00.000Z';
  dbState = { queue: [], originalQueue: [], currentIndex: 0, currentPositionMs: 0, isPlaying: false, volume: 0.5, isShuffled: false, activeDevice: { id: null, name: null, type: null }, queueUpdatedAt: t0, positionUpdatedAt: t0, playStateUpdatedAt: t0, updatedAt: t0 };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (!String(url).startsWith('/api/playback/state')) return { ok: true, json: async () => ({}) };
    if (init?.method === 'POST') {
      const b = JSON.parse(init.body ?? '{}');
      if (net[b.deviceId] !== 'up') throw new Error('offline');
      if (b.queueUpdatedAt >= (dbState.queueUpdatedAt as string)) Object.assign(dbState, { queue: b.queue, currentIndex: b.currentIndex, queueUpdatedAt: b.queueUpdatedAt });
      if (b.positionUpdatedAt >= (dbState.positionUpdatedAt as string)) Object.assign(dbState, { currentPositionMs: b.currentPositionMs, positionUpdatedAt: b.positionUpdatedAt });
      if (b.playStateUpdatedAt >= (dbState.playStateUpdatedAt as string)) Object.assign(dbState, { isPlaying: b.isPlaying, playStateUpdatedAt: b.playStateUpdatedAt });
      if (b.isPlaying) dbState.activeDevice = { id: b.deviceId, name: b.deviceName, type: null };
    }
    return { ok: true, json: async () => structuredClone(dbState) };
  }));
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { setupPlaybackWebSocket } = await vi.importActual<typeof import('../../services/playback-websocket')>('../../services/playback-websocket');
  const wss = Object.assign(new EventEmitter(), { clients: new Set() });
  setupPlaybackWebSocket(wss as never, async () => { await new Promise((r) => setTimeout(r, lookupMs)); return 'u1'; });
  connect = (ws, req) => { wss.emit('connection', ws, req); return flush(); };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function pcPlaysPhoneFollows() {
  const pc = await boot('pc', 'Windows Desktop');
  pc.store.setState({ playlist: ['s1', 's2', 's3'].map(sync) as never, currentSongIndex: 0 });
  pc.S().setIsPlaying(true); await flush();
  await vi.advanceTimersByTimeAsync(100); await flush();
  const phone = await boot('phone', 'iOS Phone'); await flush(60); await vi.advanceTimersByTimeAsync(100); await flush(60);
  return { pc, phone };
}
/** The PC's song moves on as its player reports it. */
const pass = async (pc: { S: () => { isPlaying: boolean; currentTime: number; setCurrentTime: (n: number) => void } }, sec: number) => {
  for (let i = 0; i < sec; i++) { await vi.advanceTimersByTimeAsync(1000); if (pc.S().isPlaying) pc.S().setCurrentTime(pc.S().currentTime + 1); }
  await flush();
};
const socketOf = (d: string) => all.filter(([x]) => x === d).at(-1)![1];

for (const how of ['down', 'dead'] as Mode[]) {
  it(`Play here with the phone's connection ${how}: the PC stops, the phone starts where the PC was`, async () => {
    const { pc, phone } = await pcPlaysPhoneFollows();
    expect(phone.S().remoteDevice).toMatchObject({ isPlaying: true, deviceName: 'Windows Desktop' });
    await pass(pc, 30);
    if (how === 'down') { net.phone = 'down'; socketOf('phone').drop(); } else socketOf('phone').dead = true; // left the app
    await pass(pc, 24);
    const pcAt = pc.S().currentTime;
    phone.S().setIsPlaying(true); await flush();                                // Play here
    const phoneAt = phone.S().currentTime;
    expect(pc.S().isPlaying).toBe(true);                                        // can't know yet
    log.length = 0;
    net.phone = 'up'; for (let i = 0; i < 90 && pc.S().isPlaying; i++) { await vi.advanceTimersByTimeAsync(1000); await flush(); } // reconnects by itself
    await flush(80);
    expect(Math.abs(phoneAt - pcAt)).toBeLessThan(2);
    expect(pc.S().isPlaying).toBe(false);
    expect(phone.S().isPlaying).toBe(true);
    const said = () => log.filter((l) => !l.includes('heartbeat')).length; const before = said(); await vi.advanceTimersByTimeAsync(60_000); await flush(60);
    expect(said() - before).toBeLessThan(4);                                // and they go quiet
    pc.hook.unmount(); phone.hook.unmount();
  });
}

it('and back: the PC takes over again, the phone stops, once', async () => {
  const { pc, phone } = await pcPlaysPhoneFollows();
  await pass(pc, 20);
  phone.S().setIsPlaying(true); await flush(80);
  expect([pc.S().isPlaying, phone.S().isPlaying]).toEqual([false, true]);
  await vi.advanceTimersByTimeAsync(10_000); await flush();
  log.length = 0;
  pc.S().setIsPlaying(true); await flush(80);
  expect([pc.S().isPlaying, phone.S().isPlaying]).toEqual([true, false]);
  pc.hook.unmount(); phone.hook.unmount();
});
