// @vitest-environment jsdom
/**
 * The iOS app's player goes on without its page: a song tapped as the app opens, a page that
 * reloads, a locked phone. Real store, sync hook and engine together, with a small server and
 * a phone that answer the way the real ones do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

type Cb = (data: unknown) => void;
const phone = vi.hoisted(() => ({
  listeners: {} as Record<string, Array<(data: unknown) => void>>,
  calls: [] as Array<{ name: string; arg?: unknown }>,
  state: {} as Record<string, unknown>,
}));
vi.mock('@/lib/mobile/native-audio', () => {
  const rec = (name: string) => (arg?: unknown) => { phone.calls.push({ name, arg }); return Promise.resolve(); };
  const NativeAudio = new Proxy({}, {
    get: (_t, name: string) => {
      if (name === 'then') return undefined;
      if (name === 'getState') return () => Promise.resolve(phone.state);
      if (name === 'addListener') {
        return (event: string, cb: Cb) => {
          (phone.listeners[event] ??= []).push(cb);
          return Promise.resolve({ remove: async () => { phone.listeners[event] = phone.listeners[event].filter((x) => x !== cb); } });
        };
      }
      return rec(name);
    },
  });
  return { NativeAudio, isNativeAudioAvailable: () => true };
});
vi.mock('@/lib/services/navidrome', () => ({ scrobbleSong: vi.fn(async () => true), scrobbleAtThreshold: vi.fn(async () => {}) }));
const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: auth.user ? { user: auth.user } : null }) } }));
const socket = vi.hoisted(() => ({ readyState: 0, sent: [] as Array<{ type: string; payload?: Record<string, unknown> }>, onOpen: undefined as (() => void) | undefined }));
vi.mock('../../utils/websocket', () => ({
  createReconnectingWebSocket: (_url: string, opts: { onOpen?: () => void }) => {
    socket.onOpen = opts.onOpen;
    return { get readyState() { return socket.readyState; }, send: (m: string) => { socket.sent.push(JSON.parse(m)); }, close: () => {}, revive: () => {} };
  },
}));

import { useAudioStore } from '@/lib/stores/audio';
import { getDeviceId } from '@/lib/utils/device';
import { handleIncomingMessage, usePlaybackSync } from '../usePlaybackSync';
import { useNativeAudioEngine } from '../useNativeAudioEngine';

const at = (hhmmss: string) => `2026-12-21T${hhmmss}.000Z`;
const ms = (hhmmss: string) => Date.parse(at(hhmmss));
const ref = (id: string, source?: string) => ({ id, title: id, artist: 'A', durationSec: 200, ...(source ? { source } : {}) });
const sync = (id: string) => ({ id, name: id, title: id, artist: 'A', albumId: '', duration: 200, track: 0 });

let server: Record<string, unknown>;
const queueOnServer = () => (server.queue as { id: string }[]).map((x) => x.id);
const emit = (event: string, data: unknown) => act(() => (phone.listeners[event] ?? []).forEach((cb) => cb(data)));
const settled = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const names = () => phone.calls.map((c) => c.name);
const ids = () => useAudioStore.getState().playlist.map((x) => x.id);
const lastQueue = () => phone.calls.filter((c) => c.name === 'setQueue').at(-1)?.arg as { currentSongId: string; tracks: { id: string; source?: string }[] } | undefined;
const songEnds = (from: string, to: string) => emit('trackChanged', { songId: to, previousSongId: from, previousPositionSec: 200, previousDurationSec: 200, reason: 'crossfade' });

function openPage() {
  const opts = {
    enabled: true,
    currentSongIdRef: { current: null }, playbackSnapshotRef: { current: { currentTime: 0, duration: 0, songId: null } },
    scrobbleThresholdReachedRef: { current: false }, hasScrobbledRef: { current: false }, setIsLoading: vi.fn(),
    queryClient: { invalidateQueries: vi.fn() }, recordListeningHistory: vi.fn(), onRemoteNext: vi.fn(), onRemotePrevious: vi.fn(), onRemoteLike: vi.fn(),
  };
  return renderHook(() => { usePlaybackSync(); useNativeAudioEngine(opts as never); });
}
/** The session loads a moment after the page, and only then the server's queue comes. */
const signIn = async (page: ReturnType<typeof openPage>) => {
  auth.user = { id: 'u1' };
  page.rerender();
  await settled();
  act(() => { socket.readyState = 1; socket.onOpen?.(); });
  await settled();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ms('16:26:20'));
  auth.user = null;
  socket.readyState = 0;
  socket.sent = [];
  phone.calls.length = 0;
  for (const k of Object.keys(phone.listeners)) delete phone.listeners[k];
  // A page that has just loaded: the store is empty, whatever was there before.
  useAudioStore.setState(useAudioStore.getInitialState(), true);
  server = {
    queue: ['o1', 'o2', 'o3'].map(sync), originalQueue: [], currentIndex: 0, currentPositionMs: 30_000, isPlaying: false, volume: 0.5, isShuffled: false,
    activeDevice: { id: null, name: null, type: null },
    queueUpdatedAt: at('09:00:00'), positionUpdatedAt: at('09:00:00'), playStateUpdatedAt: at('09:00:00'), updatedAt: at('09:00:00'),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (!String(url).startsWith('/api/playback/state')) return { ok: true, json: async () => ({}) };
    if (init?.method === 'POST') { // as src/routes/api/playback/state.ts merges it
      const b = JSON.parse(init.body ?? '{}');
      if ((b.queueUpdatedAt || at('23:59:59')) >= (server.queueUpdatedAt as string)) Object.assign(server, { queue: b.queue, currentIndex: b.currentIndex, isShuffled: b.isShuffled, queueUpdatedAt: b.queueUpdatedAt });
      if ((b.playStateUpdatedAt || at('23:59:59')) >= (server.playStateUpdatedAt as string)) Object.assign(server, { isPlaying: b.isPlaying, playStateUpdatedAt: b.playStateUpdatedAt });
      if ((b.positionUpdatedAt || at('23:59:59')) >= (server.positionUpdatedAt as string)) Object.assign(server, { currentPositionMs: b.currentPositionMs, positionUpdatedAt: b.positionUpdatedAt });
      if (b.isPlaying) server.activeDevice = { id: b.deviceId, name: b.deviceName, type: null };
    }
    return { ok: true, json: async () => structuredClone(server) };
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('a song tapped as the app opens (2026-12-21 16:26:18)', () => {
  beforeEach(() => {
    phone.state = {
      songId: 'n1', isPlaying: true, positionSec: 2,
      queue: { songs: ['n1', 'n2', 'n3', 'n4', 'n5'].map((x) => ref(x)), index: 0, moreAhead: 0, playing: true, repeat: 'off', unknown: true, changedAt: ms('16:26:18'), playingSince: ms('16:26:18') },
    };
  });

  it('is not paused at the next song', async () => {
    const page = openPage();
    await signIn(page);
    songEnds('n1', 'n2');
    await settled();
    expect(names().filter((n) => n === 'pause' || n === 'play' || n === 'resume')).toEqual([]);
    page.unmount();
  });

  it("plays on into the next song, with its own queue, and the server's old one is replaced", async () => {
    const page = openPage();
    await settled();
    expect(ids()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
    await signIn(page);
    expect(ids()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']); // the older queue came, and was refused
    vi.setSystemTime(ms('16:28:42'));
    songEnds('n1', 'n2');
    await settled();
    expect(useAudioStore.getState()).toMatchObject({ currentSongIndex: 1, isPlaying: true });
    expect(lastQueue()).toMatchObject({ currentSongId: 'n2' });
    expect(queueOnServer()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
    expect(server).toMatchObject({ currentIndex: 1, isPlaying: true, activeDevice: { id: getDeviceId() } });
    page.unmount();
  });

  it('tells a computer that plays too, which then stops', async () => {
    Object.assign(server, { isPlaying: true, activeDevice: { id: 'mac', name: 'Mac', type: 'desktop' }, playStateUpdatedAt: at('16:00:00') });
    const page = openPage();
    await signIn(page);
    const told = socket.sent.filter((m) => m.type === 'state_update').at(-1);
    expect(told?.payload).toMatchObject({ isPlaying: true, playStateUpdatedAt: at('16:26:18') }); // newer than the Mac's
    act(() => handleIncomingMessage({ type: 'state', payload: { deviceId: 'mac', isPlaying: true, queue: [sync('o1')], currentIndex: 0, queueUpdatedAt: at('16:00:00'), positionUpdatedAt: at('16:00:00'), playStateUpdatedAt: at('16:00:00') } }, getDeviceId()));
    expect(useAudioStore.getState().isPlaying).toBe(true);
    expect(ids()[0]).toBe('n1');
    page.unmount();
  });
});

describe('the position saved when the song changes (2026-12-21 19:31:16)', () => {
  const list = () => {
    phone.state = {
      songId: 'n1', isPlaying: true, positionSec: 2,
      queue: { songs: ['n0', 'n1', 'n2'].map((x) => ref(x)), index: 1, moreAhead: 0, playing: true, repeat: 'off', unknown: true, changedAt: ms('16:26:18'), playingSince: ms('16:26:18') },
    };
  };
  const at109 = () => emit('positionChange', { songId: 'n1', positionSec: 109, durationSec: 200, isPlaying: true, playerState: 'playing' });

  it("is the new song's, not the last one's: closed now, it opened at 1:49", async () => {
    list();
    const page = openPage();
    await signIn(page);
    at109();
    vi.setSystemTime(ms('16:28:42'));
    emit('trackChanged', { songId: 'n2', previousSongId: 'n1', previousPositionSec: 109, previousDurationSec: 200, reason: 'skip' });
    await settled();
    expect(server).toMatchObject({ currentIndex: 2, currentPositionMs: 0 });
    expect(socket.sent.filter((m) => m.type === 'state_update').at(-1)?.payload).toMatchObject({ currentIndex: 2, currentPositionMs: 0 });
    page.unmount();
  });

  it('is kept when only its place in the queue changes', async () => {
    list();
    const page = openPage();
    await signIn(page);
    at109();
    vi.setSystemTime(ms('16:28:42'));
    act(() => useAudioStore.setState({ playlist: useAudioStore.getState().playlist.slice(1), currentSongIndex: 0 })); // n0 taken out
    await settled();
    expect(server).toMatchObject({ currentIndex: 0, currentPositionMs: 109_000 });
    page.unmount();
  });
});

describe('the page went away while the phone played', () => {
  /** Locked for a while: o2 now, and native's AI DJ dripped a pick in. */
  const later = (isPlaying: boolean) => {
    phone.state = {
      songId: 'o2', isPlaying, positionSec: 75,
      queue: { songs: [ref('o1'), ref('o2'), ref('pick', 'drip'), ref('o3')], index: 1, moreAhead: 0, playing: isPlaying, repeat: 'off', unknown: false, changedAt: ms('16:20:00'), playingSince: ms('15:00:00') },
    };
  };

  it('comes back to the song playing, with Up next as the phone shows it', async () => {
    later(true);
    const page = openPage();
    await settled();
    expect(names().filter((n) => n === 'setQueue')).toEqual([]); // nothing to say yet
    await signIn(page);
    expect(ids()).toEqual(['o1', 'o2', 'pick', 'o3']);
    expect(useAudioStore.getState()).toMatchObject({ currentSongIndex: 1, isPlaying: true, currentTime: 75 });
    expect(lastQueue()?.tracks).toMatchObject([{ id: 'pick', source: 'drip' }, { id: 'o3' }]);
    expect(queueOnServer()).toEqual(['o1', 'o2', 'pick', 'o3']);
    songEnds('o2', 'pick');
    await settled();
    expect(names().filter((n) => n === 'pause' || n === 'play')).toEqual([]);
    page.unmount();
  });

  it('paused meanwhile: Play goes on with that song, not the one from before', async () => {
    later(false);
    const page = openPage();
    await signIn(page);
    expect(useAudioStore.getState()).toMatchObject({ currentSongIndex: 1, isPlaying: false, currentTime: 75 });
    emit('remoteCommand', { command: 'play' });
    await settled();
    expect(useAudioStore.getState().isPlaying).toBe(true);
    expect(names()).not.toContain('play');
    page.unmount();
  });

  it('stops for a computer that took over since', async () => {
    later(true);
    Object.assign(server, { isPlaying: true, activeDevice: { id: 'mac', name: 'Mac', type: 'desktop' }, playStateUpdatedAt: at('16:10:00') });
    const page = openPage();
    await signIn(page);
    expect(socket.sent.filter((m) => m.type === 'sync_request').length).toBeGreaterThan(0);
    act(() => handleIncomingMessage({ type: 'state', payload: { deviceId: 'mac', deviceName: 'Mac', isPlaying: true, queue: [sync('o3')], currentIndex: 0, queueUpdatedAt: at('16:10:00'), positionUpdatedAt: at('16:10:00'), playStateUpdatedAt: at('16:10:00') } }, getDeviceId()));
    await settled();
    expect(useAudioStore.getState().isPlaying).toBe(false);
    expect(names()).toContain('pause');
    page.unmount();
  });
});
