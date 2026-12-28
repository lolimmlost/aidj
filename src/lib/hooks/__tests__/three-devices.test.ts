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

/** A browser's player, as far as useSongLoader goes: `load` says whether the file of a song comes. */
function browserPlayer(load: (id: string) => boolean) {
  const deck = Object.assign(new EventTarget(), {
    src: '', readyState: 0, currentTime: 0, duration: 200, paused: true, error: { code: 4 },
    getAttribute: () => deck.src, removeAttribute: () => {}, load: () => {}, pause: () => {}, play: async () => {},
  }) as unknown as HTMLAudioElement & { readyState: number };
  const ref = <T,>(current: T) => ({ current });
  const currentSongIdRef = ref<string | null>(null);
  const loaded: string[] = [];
  return {
    loaded,
    options: {
      getActiveDeck: () => deck, setActiveDeck: () => true, clearCrossfade: () => {}, setIsLoading: () => {},
      loadSong: (x: { id: string; url: string } | null) => {
        if (!x) return;
        currentSongIdRef.current = x.id; deck.src = x.url; loaded.push(x.id);
        setTimeout(() => { if (load(x.id)) { deck.readyState = 4; deck.dispatchEvent(new Event('canplay')); } else deck.dispatchEvent(new Event('error')); }, 100);
      },
      crossfadeInProgressRef: ref(false), crossfadeJustCompletedRef: ref(false), deckARef: ref(null), deckBRef: ref(null), activeDeckRef: ref<'A' | 'B'>('A'),
      lastProgressTimeRef: ref(0), lastProgressValueRef: ref(0), currentSongIdRef, playbackSnapshotRef: ref({ currentTime: 0, duration: 0, songId: null }),
      hasScrobbledRef: ref(false), scrobbleThresholdReachedRef: ref(false), canPlayHandlerRef: ref(null), errorHandlerRef: ref(null),
      ensureGraphInitializedRef: ref(() => {}), consecutiveFailuresRef: ref(0),
    },
  };
}

async function boot(device: string, name: string, player?: ReturnType<typeof browserPlayer>) {
  vi.resetModules();
  const info = { deviceId: device, deviceName: name, deviceType: 'x' };
  for (const path of ['@/lib/utils/device', '../../utils/device']) vi.doMock(path, () => ({ getDeviceInfo: () => info, getDeviceId: () => device }));
  vi.doMock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
  vi.stubGlobal('WebSocket', socketClass(device));
  const { renderHook } = await import('@testing-library/react');
  const { useAudioStore } = await import('@/lib/stores/audio');
  const s = await import('../usePlaybackSync');
  const { useSongLoader } = await import('../useSongLoader');
  const hook = renderHook(() => {
    s.usePlaybackSync();
    const { playlist, currentSongIndex, setIsPlaying, setCurrentTime } = useAudioStore();
    useSongLoader({ ...(player ?? browserPlayer(() => true)).options, playlist, currentSongIndex, setIsPlaying, setCurrentTime, enabled: !!player } as never);
  });
  await flush();
  const S = () => useAudioStore.getState();
  const { trackSource } = await import('../useNativeAudioEngine');
  return { store: useAudioStore, hook, S, labels: () => S().playlist.map((x) => trackSource(x.id, S()) ?? '-'), shows: () => (S().isPlaying ? 'itself' : S().remoteDevice?.isPlaying ? S().remoteDevice?.deviceName : null) };
}
let apps: Array<Awaited<ReturnType<typeof boot>>> = [];
const pass = async (sec: number) => {
  for (let i = 0; i < sec * 4; i++) { await vi.advanceTimersByTimeAsync(250); for (const a of apps) if (a.S().isPlaying) a.S().setCurrentTime(a.S().currentTime + 0.25); }
  await flush();
};
async function computerPlays(...others: Array<[string, string, ReturnType<typeof browserPlayer>?]>) {
  const pc = await boot('pc', 'Computer');
  apps = [pc];
  pc.store.setState({ playlist: ['s1', 's2', 's3'].map(song) as never, currentSongIndex: 0 });
  pc.S().setIsPlaying(true);
  await pass(1);
  for (const [id, name, player] of others) { apps.push(await boot(id, name, player)); await flush(80); }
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

// 2026-12-23 11:42:42, live: the AI DJ's songs were tapped on the phone, and half a second later its queue was
// back to one song. A paused tab had been signed out: it couldn't load them, took them for broken, and removed
// them from the queue, which is everybody's.
it('a paused browser that cannot load what plays elsewhere leaves the queue alone', async () => {
  const signedOut = browserPlayer((id) => id === 's1');
  const [pc, , tab] = await computerPlays(['phone', 'Phone'], ['tab', 'Firefox', signedOut]);
  const queue = ['s1', 's2', 's3'];
  pc.S().nextSong(); await flush(200);
  await pass(3);
  expect(signedOut.loaded).toContain('s2'); // it did try
  for (const a of apps) expect(a.S().playlist.map((x) => x.id)).toEqual(queue);
  expect([pc.S().currentSongIndex, tab.S().currentSongIndex]).toEqual([1, 1]);
  expect((saved.queue as Array<{ id: string }>).map((x) => x.id)).toEqual(queue);
});

// 2026-12-23: the AI DJ had added three songs. The app was closed and opened again, and they looked like yours.
it('who added a song is known on every device, and after a restart', async () => {
  const [pc, phone] = await computerPlays(['phone', 'Phone']);
  const st = pc.S();
  pc.store.setState({
    playlist: [...st.playlist, ...['ai', 'drip', 'later'].map(song)] as never,
    aiQueuedSongIds: new Set(['ai', 'drip']), aiDripSongIds: new Set(['drip']), userQueuedSongIds: { later: 'end' },
  });
  await pass(3);
  const labels = ['-', '-', '-', 'ai', 'drip', 'queue'];
  expect(pc.labels()).toEqual(labels);
  expect(phone.labels()).toEqual(labels);
  apps.splice(0).forEach((a) => a.hook.unmount()); // all closed: only the server has the queue
  const again = await boot('phone', 'Phone');
  apps = [again];
  await flush(80);
  expect(again.S().playlist).toHaveLength(6);
  expect(again.labels()).toEqual(labels);
  expect(again.S().playlist.every((x) => !('source' in x))).toBe(true); // kept in one place only: a list you start later has none
});

it('a page from before that is still open sends none: what is known stays', async () => {
  const [pc, phone] = await computerPlays(['phone', 'Phone']);
  phone.store.setState({ aiQueuedSongIds: new Set(['s3']) });
  const line = sockets.filter((x) => x.device === 'pc').at(-1)!;
  line.server.emit('message', Buffer.from(JSON.stringify({ type: 'state_update', deviceId: 'pc', payload: { queue: ['s1', 's2', 's3'].map(song), originalQueue: [], currentIndex: 1, currentPositionMs: 0, isPlaying: true, volume: 1, isShuffled: false, deviceId: 'pc', deviceName: 'Computer', queueUpdatedAt: '2026-12-22T20:10:00.000Z', positionUpdatedAt: '2026-12-22T20:10:00.000Z', playStateUpdatedAt: pc.S().playStateUpdatedAt } })));
  await flush(80);
  expect(phone.S().currentSongIndex).toBe(1);
  expect(phone.labels()).toEqual(['-', '-', 'ai']);
});
