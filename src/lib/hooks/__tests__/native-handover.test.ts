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
  /** Set: getState waits here until the test lets an answer go. */
  held: null as null | Array<() => void>,
  /** What getState was asked. */
  asked: [] as unknown[],
}));
vi.mock('@/lib/mobile/native-audio', () => {
  const rec = (name: string) => (arg?: unknown) => { phone.calls.push({ name, arg }); return Promise.resolve(); };
  const NativeAudio = new Proxy({}, {
    get: (_t, name: string) => {
      if (name === 'then') return undefined;
      if (name === 'getState') {
        return (o?: unknown) => phone.asked.push(o) && (phone.held ? new Promise((r) => { phone.held?.push(() => r(phone.state)); }) : Promise.resolve(phone.state));
      }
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
import { usePreferencesStore } from '@/lib/stores/preferences';
import { getDeviceId } from '@/lib/utils/device';
import { registerHandoffSeekApplier, resetHandoffState } from '@/lib/services/playback-handoff';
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
  return Object.assign(renderHook(() => { usePlaybackSync(); useNativeAudioEngine(opts as never); }), { opts });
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
  phone.held = null;
  phone.asked.length = 0;
  for (const k of Object.keys(phone.listeners)) delete phone.listeners[k];
  resetHandoffState();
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
      if (b.positionSongId !== undefined) { // only the place
        const otherSong = queueOnServer()[server.currentIndex as number] !== b.positionSongId;
        if (!otherSong && b.positionUpdatedAt >= (server.positionUpdatedAt as string)) Object.assign(server, { currentPositionMs: b.currentPositionMs, positionUpdatedAt: b.positionUpdatedAt });
        return { ok: true, json: async () => ({ otherSong }) };
      }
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

  describe('and is paused at 1:00 on a song that', () => {
    const pausedAt = (when: string) => {
      later(false);
      phone.state = { ...phone.state, positionSec: 60, queue: { ...(phone.state.queue as object), changedAt: ms(when) } };
      Object.assign(server, { queue: ['o1', 'o2', 'pick', 'o3'].map(sync), currentIndex: 1, queueUpdatedAt: at('15:00:00') });
    };
    const seeks = () => phone.calls.filter((c) => c.name === 'seek').map((c) => c.arg);

    it('a computer has played on to 3:00 since: it is at 3:00 here too, and stays so on the server', async () => {
      pausedAt('16:00:00');
      Object.assign(server, { currentPositionMs: 180_000, positionUpdatedAt: at('16:10:00'), playStateUpdatedAt: at('16:10:00') });
      const page = openPage();
      await signIn(page);
      expect(useAudioStore.getState()).toMatchObject({ currentSongIndex: 1, isPlaying: false, currentTime: 180 });
      expect(seeks()).toEqual([{ positionSec: 180 }]); // Play on a native screen goes on from there
      emit('remoteCommand', { command: 'play' });
      await settled();
      expect(names()).not.toContain('play'); // it has the song: no new start
      expect(server).toMatchObject({ currentPositionMs: 180_000 });
      page.unmount();
    });

    it("the server only has an older place for: the phone's own counts, with its own time", async () => {
      pausedAt('16:20:00');
      Object.assign(server, { currentPositionMs: 5_000, positionUpdatedAt: at('16:10:00') });
      const page = openPage();
      await signIn(page);
      expect(useAudioStore.getState()).toMatchObject({ currentTime: 60, positionUpdatedAt: at('16:20:00') });
      expect(seeks()).toEqual([]);
      page.unmount();
    });
  });

  describe('and shuffle was switched meanwhile', () => {
    const list = (songs: string[], over: Record<string, unknown>) => {
      phone.state = {
        songId: 'o1', isPlaying: true, positionSec: 75,
        queue: { songs: songs.map((x) => ref(x)), index: 0, moreAhead: 0, playing: true, repeat: 'off', unknown: false, changedAt: ms('16:20:00'), playingSince: ms('15:00:00'), ...over },
      };
      Object.assign(server, { queue: ['o1', 'o2', 'o3', 'o4'].map(sync) });
    };
    const st = () => useAudioStore.getState();

    it('on: the order of the phone stays, and shuffle off puts the old one back', async () => {
      list(['o1', 'o4', 'o2', 'o3'], { shuffle: true, original: ['o2', 'o3', 'o4'] });
      const page = openPage();
      await signIn(page);
      expect(ids()).toEqual(['o1', 'o4', 'o2', 'o3']);
      expect(lastQueue()).toMatchObject({ shuffle: true, tracks: [{ id: 'o4' }, { id: 'o2' }, { id: 'o3' }] });
      expect(server).toMatchObject({ isShuffled: true });
      act(() => st().toggleShuffle());
      expect(ids()).toEqual(['o1', 'o2', 'o3', 'o4']);
      page.unmount();
    });

    it("on, by a build that doesn't say when (up to rev46)", async () => {
      list(['o1', 'o4', 'o2', 'o3'], { original: ['o2', 'o3', 'o4'], changedAt: ms('08:00:00') });
      const page = openPage();
      await signIn(page);
      expect(ids()).toEqual(['o1', 'o4', 'o2', 'o3']);
      expect(st().isShuffled).toBe(true);
      page.unmount();
    });

    it('on, but another device has changed the queue since: that counts', async () => {
      list(['o1', 'o4', 'o2', 'o3'], { shuffle: true, original: ['o2', 'o3', 'o4'] });
      Object.assign(server, { queue: ['o1', 'o3'].map(sync), queueUpdatedAt: at('16:25:00') });
      const page = openPage();
      await signIn(page);
      expect(ids()).toEqual(['o1', 'o3']);
      page.unmount();
    });

    it("off, of an order only the page knows: it is put back", async () => {
      list(['o1', 'o4', 'o2', 'o3'], { shuffle: false });
      Object.assign(server, { queue: ['o1', 'o4', 'o2', 'o3'].map(sync), originalQueue: ['o1', 'o2', 'o3', 'o4'].map(sync), isShuffled: true });
      const page = openPage();
      await signIn(page);
      expect(st().isShuffled).toBe(false);
      expect(lastQueue()).toMatchObject({ shuffle: false, tracks: [{ id: 'o2' }, { id: 'o3' }, { id: 'o4' }] });
      page.unmount();
    });

    it('not at all: a shuffle from the page stays one', async () => {
      list(['o1', 'o4', 'o2', 'o3'], { shuffle: true });
      Object.assign(server, { queue: ['o1', 'o4', 'o2', 'o3'].map(sync), originalQueue: ['o1', 'o2', 'o3', 'o4'].map(sync), isShuffled: true });
      const page = openPage();
      await signIn(page);
      expect(st().isShuffled).toBe(true);
      expect(st().originalQueue.map((x) => x.id)).toEqual(['o1', 'o2', 'o3', 'o4']);
      page.unmount();
    });
  });

  describe('and something is pressed as it loads, just when the queue of the server comes', () => {
    /** The press asks native, the server's queue asks again, and the answers come in that order. */
    const press = async (event: string, data: Record<string, unknown>) => {
      phone.state = {
        songId: 'o1', isPlaying: true, positionSec: 75,
        queue: { songs: ['o1', 'o2', 'o3'].map((x) => ref(x)), index: 0, moreAhead: 0, playing: true, repeat: 'off', unknown: false, changedAt: ms('16:20:00'), playingSince: ms('15:00:00') },
      };
      phone.held = [];
      const answer = async (list: Array<() => void> | undefined) => { list?.forEach((go) => go()); await settled(); };
      const page = openPage();
      await settled();
      await answer(phone.held.splice(0)); // what it asks as it loads
      emit(event, data);
      const first = phone.held.splice(0);
      await signIn(page);
      await answer(first);
      await answer(phone.held.splice(0));
      await answer(phone.held.splice(0));
      return page;
    };

    it('a tap in Up next plays that song', async () => {
      const page = await press('queueCommand', { op: 'jump', songId: 'o3', position: 1 });
      expect(phone.calls.filter((c) => c.name === 'play').map((c) => (c.arg as { id: string }).id)).toEqual(['o3']);
      page.unmount();
    });

    it("Next goes on from the phone's song, once, with the page following it", async () => {
      const page = await press('remoteCommand', { command: 'next' });
      expect(page.opts.onRemoteNext).toHaveBeenCalledTimes(1);
      expect(useAudioStore.getState()).toMatchObject({ isPlaying: true, currentSongIndex: 0 });
      expect(ids()).toEqual(['o1', 'o2', 'o3']);
      expect(names()).not.toContain('pause');
      page.unmount();
    });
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

describe('Play here while a computer plays (2026-12-21 19:56)', () => {
  const T = '16:30:00'; // the phone hears from the computer
  const later = (sec: number) => new Date(ms(T) + sec * 1000).toISOString();
  /** What the computer says about itself. */
  const pc = (over: Record<string, unknown> = {}) => act(() => handleIncomingMessage({ type: 'state', payload: {
    deviceId: 'pc', deviceName: 'Windows Desktop', isPlaying: true, queue: ['d1', 'd2', 'd3'].map(sync), currentIndex: 0, currentPositionMs: 9_000,
    // As it sends them: the position is from now, its stamp still from its last push.
    queueUpdatedAt: at('16:29:00'), positionUpdatedAt: at('16:29:51'), playStateUpdatedAt: at('16:20:00'), ...over,
  } }, getDeviceId()));
  /** The app is open, nothing is loaded on the phone, and it shows the computer's song. */
  const following = async () => {
    phone.state = {};
    const page = openPage();
    await signIn(page);
    vi.setSystemTime(ms(T));
    pc();
    await settled();
    socket.sent = [];
    return page;
  };
  const playHere = async () => { emit('remoteCommand', { command: 'takeover' }); await settled(); };
  const plays = () => phone.calls.filter((c) => c.name === 'play').map((c) => c.arg as { id: string; atSec?: number });
  const saidWePlay = () => socket.sent.filter((m) => m.type === 'state_update' && m.payload?.isPlaying === true);
  const shownOn = () => (lastQueue() as unknown as { remoteDevice: string | null }).remoteDevice;

  it('starts where the computer is now, not where it was when the phone last heard from it', async () => {
    const page = await following();
    vi.setSystemTime(ms(T) + 53_000);
    await playHere();
    expect(plays()).toMatchObject([{ id: 'd1', atSec: 62 }]);
    expect(useAudioStore.getState().currentTime).toBe(62);
    expect(saidWePlay().at(-1)?.payload).toMatchObject({ currentPositionMs: 62_000, playStateUpdatedAt: later(53) });
    expect(server).toMatchObject({ isPlaying: true, currentPositionMs: 62_000 });
    expect(shownOn()).toBeNull(); // the phone is the player now
    page.unmount();
  });

  it('also when the phone read it from the server, where the position is from the last push', async () => {
    phone.state = {};
    Object.assign(server, {
      queue: ['d1', 'd2'].map(sync), currentIndex: 0, isPlaying: true, activeDevice: { id: 'pc', name: 'Windows Desktop', type: 'desktop' }, currentPositionMs: 2_000,
      queueUpdatedAt: at('16:25:00'), positionUpdatedAt: at('16:25:20'), playStateUpdatedAt: at('16:20:00'),
    });
    const page = openPage();
    await signIn(page); // 16:26:20, a minute after that push
    vi.setSystemTime(ms('16:26:30'));
    await playHere();
    expect(plays()).toMatchObject([{ id: 'd1', atSec: 72 }]);
    page.unmount();
  });

  it("the AIDJ tab's own Play does the same", async () => {
    const page = await following();
    vi.setSystemTime(ms(T) + 53_000);
    act(() => useAudioStore.getState().setIsPlaying(true));
    await settled();
    expect(plays()).toMatchObject([{ id: 'd1', atSec: 62 }]);
    page.unmount();
  });

  it('shows the native screens where the computer is, also when the queue is sent again later', async () => {
    const page = await following();
    const shownAt = () => (lastQueue() as unknown as { currentAtSec: number }).currentAtSec;
    expect(shownAt()).toBe(9);
    vi.setSystemTime(ms(T) + 30_000);
    act(() => useAudioStore.getState().toggleRepeat());
    expect(shownAt()).toBe(39);
    pc({ currentPositionMs: 150_000 }); // it was seeked: native has to hear that
    expect(shownAt()).toBe(150);
    page.unmount();
  });

  it('starts where you dragged the scrubber to while following', async () => {
    const seeks: unknown[] = [];
    registerHandoffSeekApplier((r) => { seeks.push(r); return true; });
    const page = await following();
    emit('remoteCommand', { command: 'seek', positionSec: 120 });
    vi.setSystemTime(ms(T) + 5_000);
    await playHere();
    expect(plays()).toMatchObject([{ id: 'd1', atSec: 125 }]);
    seeks.length = 0;
    pc({ isPlaying: false, handoff: { songId: 'd1', positionMs: 14_000, targetDeviceId: getDeviceId() } });
    expect(seeks).toEqual([]); // not moved back to the computer's place
    page.unmount();
  });

  it("is corrected by the computer's exact position, which it sends as it stops", async () => {
    const seeks: unknown[] = [];
    registerHandoffSeekApplier((r) => { seeks.push(r); return true; });
    const page = await following();
    vi.setSystemTime(ms(T) + 53_000);
    await playHere();
    seeks.length = 0;
    vi.setSystemTime(ms(T) + 55_000); // it heard us two seconds later; it had been seeked to 2:00
    pc({ isPlaying: false, currentPositionMs: 122_000, handoff: { songId: 'd1', positionMs: 122_000, targetDeviceId: getDeviceId() } });
    expect(seeks).toEqual([{ songId: 'd1', shiftSec: -58 }]);
    page.unmount();
  });

  describe('makes the computer stop', () => {
    const phoneState = () => useAudioStore.getState();

    it('also when the socket was down at the tap: it is told once that is back (19:56:14)', async () => {
      const page = await following();
      socket.readyState = 3; // iOS dropped it while the app was away
      vi.setSystemTime(ms(T) + 53_000);
      await playHere();
      expect(saidWePlay()).toEqual([]);
      vi.setSystemTime(ms(T) + 54_000);
      act(() => { socket.readyState = 1; socket.onOpen?.(); });
      await settled();
      expect(saidWePlay()).toMatchObject([{ payload: { playStateUpdatedAt: later(53) } }]);
      pc({ currentPositionMs: 63_000 }); // its answer to our question, from before it heard
      await settled();
      expect(phoneState().isPlaying).toBe(true);
      expect(phoneState().remoteDevice?.isPlaying ?? false).toBe(false);
      expect(shownOn()).toBeNull(); // the screens said "Playing on Windows Desktop" again here
      page.unmount();
    });

    it('also when the message went into a socket that was dead but said open', async () => {
      const page = await following();
      await playHere();
      socket.sent = []; // it never arrived
      vi.setSystemTime(ms(T) + 60_000);
      act(() => socket.onOpen?.()); // the watchdog made a new one
      expect(saidWePlay()).toEqual([]);
      pc({ currentPositionMs: 69_000 });
      expect(saidWePlay()).toMatchObject([{ payload: { playStateUpdatedAt: later(0) } }]);
      page.unmount();
    });

    it('telling it again at most every few seconds', async () => {
      const page = await following();
      await playHere();
      socket.sent = [];
      vi.setSystemTime(ms(T) + 10_000);
      pc(); pc(); pc();
      expect(saidWePlay()).toHaveLength(1);
      vi.setSystemTime(ms(T) + 14_000);
      pc();
      expect(saidWePlay()).toHaveLength(2);
      page.unmount();
    });

    it("and doesn't follow it to its next song meanwhile", async () => {
      const page = await following();
      await playHere();
      pc({ currentIndex: 1, currentPositionMs: 0, queueUpdatedAt: later(20) });
      await settled();
      expect(phoneState()).toMatchObject({ currentSongIndex: 0, isPlaying: true });
      expect(plays()).toHaveLength(1);
      page.unmount();
    });

    it.each<[string, () => void]>([
      ['Play here', () => emit('remoteCommand', { command: 'takeover' })],
      ['a list started on a native screen', () => emit('queueReplaced', { index: 0, songs: [ref('n1'), ref('n2')] })],
    ])('also when its clock runs minutes ahead: %s', async (_what, start) => {
      const page = await following();
      pc({ playStateUpdatedAt: later(300) });
      start();
      await settled();
      expect(String(saidWePlay().at(-1)?.payload?.playStateUpdatedAt) > later(300)).toBe(true);
      pc({ playStateUpdatedAt: later(300) });
      expect(phoneState().isPlaying).toBe(true);
      page.unmount();
    });

    it("and an answer from the server that was too early doesn't make it the player again", async () => {
      const page = await following();
      vi.setSystemTime(ms(T) + 53_000);
      await playHere();
      for (const positionSec of [62, 70]) emit('positionChange', { songId: 'd1', positionSec, durationSec: 200, isPlaying: true, playerState: 'playing' });
      // Asked for before our own push was in: the computer still plays there.
      act(() => phoneState().applyServerState({
        ...(server as object), activeDevice: { id: 'pc', name: 'Windows Desktop', type: 'desktop' }, isPlaying: true,
        currentPositionMs: 9_000, queueUpdatedAt: at('16:29:00'), positionUpdatedAt: at(T), playStateUpdatedAt: at('16:20:00'),
      } as never));
      expect(phoneState().remoteDevice?.isPlaying).toBe(false);
      vi.setSystemTime(ms(T) + 90_000);
      emit('remoteCommand', { command: 'pause' });
      act(() => phoneState().setIsPlaying(true));
      expect(phoneState().currentTime).toBe(70); // on from our own place
      page.unmount();
    });
  });
});

describe('a list playing on the phone', () => {
  /** The phone started this list itself, and the page follows it. */
  const plays = async (songs: Array<string | ReturnType<typeof ref>>, index = 0, queue: Record<string, unknown> = {}) => {
    const list = songs.map((x) => (typeof x === 'string' ? ref(x) : x));
    phone.state = {
      songId: list[index].id, isPlaying: true, positionSec: 2,
      queue: { songs: list, index, moreAhead: 0, playing: true, repeat: 'off', unknown: true, changedAt: ms('16:26:18'), playingSince: ms('16:26:18'), ...queue },
    };
    const page = openPage();
    await signIn(page);
    vi.setSystemTime(ms('16:28:42'));
    return page;
  };
  const moves = async (from: string, to: string, reason: string, atSec = 200) => {
    emit('trackChanged', { songId: to, previousSongId: from, previousPositionSec: atSec, previousDurationSec: 200, reason });
    await settled();
  };
  const upNext = () => lastQueue()?.tracks.map((t) => t.id);
  const current = () => { const s = useAudioStore.getState(); return s.playlist[s.currentSongIndex]?.id; };

  it('offline: the songs it passes over, not stored, stay up next', async () => {
    const page = await plays(['n1', 'n2', 'n3', 'n4', 'n5']);
    await moves('n1', 'n4', 'ended'); // only n4 is on the phone
    expect(current()).toBe('n4');
    expect(upNext()).toEqual(['n2', 'n3', 'n5']); // the same as native's own list
    expect(ids()).toEqual(['n1', 'n4', 'n2', 'n3', 'n5']);
    await moves('n4', 'n2', 'skip', 30); // the signal is back
    expect(upNext()).toEqual(['n3', 'n5']);
    page.unmount();
  });

  it("keeps a Play next pick the phone hadn't heard of when it went on", async () => {
    const page = await plays(['n1', 'n2', 'n3']);
    act(() => useAudioStore.getState().addToQueueNext([{ ...sync('x'), url: '' } as never]));
    await moves('n1', 'n2', 'crossfade');
    expect(upNext()).toEqual(['x', 'n3']);
    page.unmount();
  });

  it("skipping a song of your own list is no thumbs-down, though the AI DJ picked it in an earlier one", async () => {
    const page = await plays([ref('n1'), ref('pick', 'ai'), ref('n3')]);
    expect(lastQueue()?.tracks[0]).toMatchObject({ id: 'pick', source: 'ai' });
    emit('queueReplaced', { index: 0, songs: ['a', 'pick', 'b'].map((x) => ref(x)) }); // your playlist has it too
    await settled();
    expect(lastQueue()?.tracks.map((t) => t.source)).toEqual([undefined, undefined]);
    await moves('a', 'pick', 'ended');
    vi.mocked(fetch).mockClear();
    await moves('pick', 'b', 'skip', 20);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/recommendations/feedback'))).toEqual([]);
    page.unmount();
  });

  it('shuffled on repeat all, goes round in the same order: none passed over, none twice', async () => {
    const page = await plays(['n3', 'n1', 'n4', 'n2'], 0, { repeat: 'all', shuffle: true, original: ['n1', 'n2', 'n3', 'n4'] });
    expect(useAudioStore.getState()).toMatchObject({ isShuffled: true, repeatMode: 'all' });
    const lap = () => upNext()?.slice(0, 3);
    const heard: string[] = [];
    let was = 'n3';
    for (const to of ['n1', 'n4', 'n2', 'n3', 'n1', 'n4', 'n2', 'n3']) { // two laps, as native plays them
      const order = [...(upNext() ?? [])];
      await moves(was, to, 'ended');
      expect(current()).toBe(to);
      expect(order[0]).toBe(to); // what Up next said
      expect(upNext()?.slice(0, 20)).toEqual(order.slice(1, 21)); // and it only moved up a place
      heard.push(to);
      was = to;
    }
    expect(heard.slice(0, 4)).toEqual(heard.slice(4));
    expect(lap()).toEqual(['n1', 'n4', 'n2']);
    page.unmount();
  });

  it('on repeat all, says how many songs one lap is: three songs are not fifty', async () => {
    const page = await plays(['n1', 'n2', 'n3'], 0, { repeat: 'all' });
    const sent = () => lastQueue() as unknown as { tracks: unknown[]; moreAhead: number; lapAhead: number | null };
    expect(sent().tracks).toHaveLength(50); // whole laps, for a locked phone
    expect(sent()).toMatchObject({ lapAhead: 2, moreAhead: 0 });
    act(() => useAudioStore.getState().toggleRepeat()); // one
    expect(sent().lapAhead).toBeNull();
    page.unmount();
  });

  it('goes back, and catches up from another place, without moving songs around', async () => {
    const page = await plays(['n1', 'n2', 'n3', 'n4'], 2);
    await moves('n3', 'n2', 'previous', 1);
    expect(ids()).toEqual(['n1', 'n2', 'n3', 'n4']);
    await moves('n3', 'n4', 'ended'); // the store isn't at n3: it only goes to where the phone is
    expect([ids(), current()]).toEqual([['n1', 'n2', 'n3', 'n4'], 'n4']);
    page.unmount();
  });
});

describe('the same song paused on the phone and playing on a computer', () => {
  const st = () => useAudioStore.getState();
  const plays = () => phone.calls.filter((c) => c.name === 'play').map((c) => c.arg as { id: string; atSec?: number });
  const pc = (over: Record<string, unknown>) => act(() => handleIncomingMessage({ type: 'state', payload: {
    deviceId: 'pc', deviceName: 'Windows Desktop', isPlaying: true, queue: ['n1', 'n2'].map(sync), currentIndex: 0, currentPositionMs: 5_000,
    queueUpdatedAt: at('16:40:00'), positionUpdatedAt: at('16:40:00'), playStateUpdatedAt: at('16:40:00'), ...over,
  } }, getDeviceId()));
  /** n1, paused on the phone at 1:00. */
  const pausedHere = async () => {
    phone.state = {
      songId: 'n1', isPlaying: true, positionSec: 2,
      queue: { songs: ['n1', 'n2'].map((x) => ref(x)), index: 0, moreAhead: 0, playing: true, repeat: 'off', unknown: true, changedAt: ms('16:26:18'), playingSince: ms('16:26:18') },
    };
    const page = openPage();
    await signIn(page);
    emit('positionChange', { songId: 'n1', positionSec: 60, durationSec: 200, isPlaying: true, playerState: 'playing' });
    emit('remoteCommand', { command: 'pause' });
    vi.setSystemTime(ms('16:40:00'));
    return page;
  };

  it.each<[string, () => void]>([
    // Builds up to rev46 start their own paused copy first, and say so.
    ['on a native screen', () => emit('remoteCommand', { command: 'play' })],
    ['in the AIDJ tab', () => act(() => st().setIsPlaying(true))],
  ])('once the computer has paused it at 3:00, Play %s goes on from there', async (_where, play) => {
    const page = await pausedHere();
    pc({});
    pc({ isPlaying: false, currentPositionMs: 180_000, positionUpdatedAt: at('16:42:55'), playStateUpdatedAt: at('16:42:55') });
    expect(lastQueue()).toMatchObject({ remoteDevice: null, currentAtSec: 180 }); // what the native screens show
    play();
    await settled();
    expect(plays()).toMatchObject([{ id: 'n1', atSec: 180 }]);
    page.unmount();
  });

  it('while the computer plays it, Play in the AIDJ tab takes it over from its place', async () => {
    const page = await pausedHere();
    pc({ currentPositionMs: 60_000 }); // it went on from the very place the phone had
    vi.setSystemTime(ms('16:40:30'));
    act(() => st().setIsPlaying(true));
    await settled();
    expect(plays()).toMatchObject([{ id: 'n1', atSec: 90 }]);
    expect(names()).not.toContain('resume');
    page.unmount();
  });

  it("tells native when the computer plays the song it shows: its own copy goes, and the time runs on", async () => {
    const page = await pausedHere();
    pc({ currentPositionMs: 60_000 });
    expect(lastQueue()).toMatchObject({ remoteDevice: 'Windows Desktop', remotePlaysCurrent: true, currentAtSec: 60 });
    page.unmount();
  });

  it("but not when the phone keeps a list of its own, newer than the computer's", async () => {
    const page = await pausedHere();
    pc({ queue: ['d1'].map(sync), queueUpdatedAt: at('09:00:00') });
    expect(lastQueue()).toMatchObject({ currentSongId: 'n1', remoteDevice: 'Windows Desktop', remotePlaysCurrent: false });
    page.unmount();
  });

  it('an older word from a computer that is paused changes nothing: the phone just resumes', async () => {
    const page = await pausedHere();
    pc({ isPlaying: false, currentPositionMs: 5_000, queueUpdatedAt: at('16:00:00'), positionUpdatedAt: at('16:00:00'), playStateUpdatedAt: at('16:00:00') });
    act(() => st().setIsPlaying(true));
    await settled();
    expect(plays()).toEqual([]);
    expect(names()).toContain('resume');
    expect(st().currentTime).toBe(60);
    page.unmount();
  });

  it('a song only the computer had goes on from where it paused, too', async () => {
    const page = await pausedHere();
    pc({ isPlaying: false, currentIndex: 1, currentPositionMs: 120_000 });
    act(() => st().setIsPlaying(true));
    await settled();
    expect(plays()).toMatchObject([{ id: 'n2', atSec: 120 }]);
    page.unmount();
  });
});

describe('a list that ran out on the locked phone', () => {
  const tick = (positionSec: number) => emit('positionChange', { songId: 'n1', isPlaying: true, positionSec, durationSec: 200, playerState: 'playing', countsPlays: true });
  /** A list of one song with the AI DJ on, and the phone locked before it had found anything. */
  async function lockedOnTheLastSong() {
    phone.state = { songId: 'n1', isPlaying: true, positionSec: 2, queue: { songs: [ref('n1')], index: 0, moreAhead: 0, playing: true, repeat: 'off', unknown: true, changedAt: ms('16:26:18'), playingSince: ms('16:26:18') } };
    const others = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith('/api/ai-dj/recommendations')) return others(url, init);
      const inQueue = new Set<string>(JSON.parse(String(init?.body)).excludeSongIds);
      return { ok: true, json: async () => ({ recommendations: Array.from({ length: 30 }, (_, i) => `x${i + 1}`).filter((x) => !inQueue.has(x)).slice(0, 3).map(sync) }) };
    }));
    const page = openPage();
    await signIn(page);
    tick(3);
    const p = usePreferencesStore.getState().preferences;
    usePreferencesStore.setState({ preferences: { ...p, recommendationSettings: { ...p.recommendationSettings, aiEnabled: true, aiDJEnabled: true, aiDJQueueThreshold: 2, aiDJBatchSize: 3 } } });
    useAudioStore.setState({ playlist: useAudioStore.getState().playlist.slice(0, 1), aiDJEnabled: true, aiDJError: null, aiDJLastQueueTime: 0, aiDJIsLoading: false });
    phone.calls.length = 0;
    return page;
  }

  it('with the page awake it goes on with the AI DJ\'s songs', async () => {
    const page = await lockedOnTheLastSong();
    emit('trackEnded', { songId: 'n1', counted: true });
    await vi.waitFor(() => expect(names()).toContain('play'));
    expect(ids().slice(0, 4)).toEqual(['n1', 'x1', 'x2', 'x3']);
    page.unmount();
  });

  it('does not start to play when you open the app an hour later', async () => {
    const page = await lockedOnTheLastSong();
    vi.setSystemTime(ms('17:30:00'));
    // All of it arrives at once, as the page wakes up.
    tick(199);
    emit('trackEnded', { songId: 'n1', counted: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(names().filter((n) => n === 'play' || n === 'resume')).toEqual([]);
    expect(useAudioStore.getState().isPlaying).toBe(false);
    expect(ids().slice(0, 4)).toEqual(['n1', 'x1', 'x2', 'x3']); // it does see to what comes after it
    expect(new Set(ids()).size).toBe(ids().length);
    page.unmount();
  });

  it('nor when the app says when it ended, or that is the first thing the page hears', async () => {
    let page = await lockedOnTheLastSong();
    emit('trackEnded', { songId: 'n1', counted: true, at: Date.now() - 60_000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(names().filter((n) => n === 'play' || n === 'resume')).toEqual([]);
    page.unmount();
    page = await lockedOnTheLastSong();
    vi.setSystemTime(ms('17:30:00'));
    emit('trackEnded', { songId: 'n1', counted: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(names().filter((n) => n === 'play' || n === 'resume')).toEqual([]);
    page.unmount();
  });

  it('is followed to the songs the phone went on with by itself', async () => {
    const page = await lockedOnTheLastSong();
    vi.setSystemTime(ms('16:40:00'));
    tick(199);
    emit('queueCommand', { op: 'ai', after: 'n1', songs: [ref('y1'), ref('y2')] });
    emit('trackChanged', { songId: 'y1', previousSongId: 'n1', previousPositionSec: 200, previousDurationSec: 200, reason: 'ended', counted: true, nativeDrips: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    const s = useAudioStore.getState();
    expect([s.playlist[s.currentSongIndex].id, s.isPlaying, ids().slice(0, 3)]).toEqual(['y1', true, ['n1', 'y1', 'y2']]);
    expect(names().filter((n) => n === 'play' || n === 'pause' || n === 'resume')).toEqual([]);
    page.unmount();
  });
});

// The app keeps the queue itself: opened again it shows the song paused, and hands the list over. Nothing is
// loaded in its player then.
describe('a queue the phone kept', () => {
  /** `listAt`: when the list itself last changed; `changedAt`: also the song or play/pause. */
  const kept = (song: string, songs: string[], more: Record<string, unknown> = {}) => ({
    songId: song, isPlaying: false, positionSec: 40, playerState: 'idle',
    queue: {
      songs: songs.map((x) => ref(x, x.startsWith('x') ? 'ai' : undefined)), index: songs.indexOf(song), moreAhead: 0, playing: false, repeat: 'off', shuffle: false, unknown: false,
      changedAt: ms('16:20:00'), listAt: ms('08:00:00'), playingSince: ms('16:00:00'), ...more,
    },
  });
  /** Play was pressed on it. */
  const playing = (state: ReturnType<typeof kept>) => ({ ...state, isPlaying: true, playerState: 'playing', queue: { ...state.queue, playing: true, changedAt: ms('16:26:21'), playingSince: ms('16:26:21') } });
  const S = () => useAudioStore.getState();
  const place = () => [ids(), S().currentSongIndex, S().currentTime, S().isPlaying];
  const five = ['s1', 's2', 's3', 's4', 's5'];
  const touched = () => names().filter((n) => n === 'play' || n === 'resume' || n === 'pause');
  beforeEach(() => { Object.assign(server, { queue: five.map(sync), currentIndex: 1, currentPositionMs: 12_000 }); });
  const opened = async () => { const page = openPage(); await signIn(page); await settled(); return page; };

  it('went on to another song while the page slept: that song and its place, in the same list, paused', async () => {
    phone.state = kept('s4', five);
    const page = await opened();
    expect(place()).toEqual([five, 3, 40, false]);
    expect(touched()).toEqual([]);
    expect(lastQueue()?.currentSongId).toBe('s4');
    page.unmount();
  });

  it('was changed there too, by the AI DJ: that list, with who added what', async () => {
    phone.state = kept('s4', ['s1', 's2', 's3', 's4', 'x1', 's5'], { listAt: ms('16:19:00') });
    const page = await opened();
    expect(place()).toEqual([['s1', 's2', 's3', 's4', 'x1', 's5'], 3, 40, false]);
    expect(S().aiQueuedSongIds.has('x1')).toBe(true);
    page.unmount();
  });

  it('songs added on another device meanwhile stay, also when the phone was paused after that', async () => {
    phone.state = kept('s4', five);
    Object.assign(server, { queue: [...five, 'n1', 'n2'].map(sync), queueUpdatedAt: at('16:10:00') });
    const page = await opened();
    expect(place()).toEqual([[...five, 'n1', 'n2'], 3, 40, false]);
    page.unmount();
  });

  it("the AI DJ's picks from while the page slept go into the list another device has changed", async () => {
    // On the phone: s1 s2 s3 [x1] s4 s5, x1 playing. On the server: s2 taken out and n1 added, later than anything here.
    phone.state = kept('x1', ['s1', 's2', 's3', 'x1', 's4', 's5', 'x2', 'x3']);
    Object.assign(server, { queue: ['s1', 's3', 's4', 's5', 'n1'].map(sync), currentIndex: 0, queueUpdatedAt: at('16:10:00') });
    const page = await opened();
    expect(place()).toEqual([['s1', 's3', 'x1', 's4', 's5', 'x2', 'x3', 'n1'], 2, 40, false]);
    expect(['x1', 'x2', 'x3', 's4'].map((x) => S().aiQueuedSongIds.has(x))).toEqual([true, true, true, false]);
    expect(queueOnServer()).toEqual(ids());
    page.unmount();
  });

  it('gives way to a newer list, also when Next was pressed on the old one just now', async () => {
    phone.state = kept('s4', five, { changedAt: ms('16:26:19') });
    Object.assign(server, { queue: ['p1', 'p2'].map(sync), currentIndex: 0, queueUpdatedAt: at('16:25:00'), positionUpdatedAt: at('16:25:00') });
    const page = await opened();
    expect([ids(), S().currentSongIndex, S().isPlaying]).toEqual([['p1', 'p2'], 0, false]);
    expect(lastQueue()?.currentSongId).toBe('p1');
    page.unmount();
  });

  it('waits for the server however long that takes, and then the newer one counts', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(ms('16:26:20'));
    phone.state = kept('s4', five);
    Object.assign(server, { queue: ['p1', 'p2'].map(sync), currentIndex: 0, queueUpdatedAt: at('16:25:00'), positionUpdatedAt: at('16:25:00') });
    const page = openPage();
    await settled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); }); // slow internet
    expect(ids()).toEqual([]);
    expect(names()).not.toContain('setQueue');
    expect(queueOnServer()).toEqual(['p1', 'p2']); // the phone's old one doesn't replace it
    await signIn(page);
    await settled();
    expect([ids(), S().currentSongIndex, S().isPlaying]).toEqual([['p1', 'p2'], 0, false]);
    page.unmount();
  });

  it('waits for it also while the phone plays: its part of a long list is not all of it', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(ms('16:26:20'));
    phone.state = playing(kept('s4', ['s3', 's4']));
    const page = openPage();
    await settled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect([ids(), queueOnServer()]).toEqual([[], five]);
    await signIn(page);
    await settled();
    expect([ids(), S().currentSongIndex, S().isPlaying]).toEqual([five, 3, true]);
    expect(touched()).toEqual([]);
    page.unmount();
  });

  it('is asked for by a page that compares, and gets the time of its list, also after an edit', async () => {
    phone.state = kept('s4', five);
    const page = await opened();
    expect(phone.asked).toContainEqual({ withQueue: true, kept: true });
    const listAt = () => (lastQueue() as unknown as { listAt: number }).listAt;
    expect(listAt()).toBe(Date.parse(S().queueUpdatedAt));
    vi.setSystemTime(ms('16:30:00'));
    act(() => useAudioStore.setState((s) => ({ playlist: s.playlist.slice(0, 4) })));
    await settled();
    expect(S().queueUpdatedAt).toBe(at('16:30:00'));
    expect([lastQueue()?.tracks, listAt()]).toEqual([[], ms('16:30:00')]);
    page.unmount();
  });

  it('Play in the page starts it where it was', async () => {
    phone.state = kept('s4', five);
    const page = await opened();
    act(() => S().setIsPlaying(true));
    expect(names()).toContain('resume');
    emit('remoteCommand', { command: 'play', cued: true }); // the phone has nothing loaded: it asks the page
    await settled();
    expect(phone.calls.filter((c) => c.name === 'play').map((c) => c.arg)).toEqual([expect.objectContaining({ id: 's4', atSec: 40 })]);
    page.unmount();
  });

  // The phone holds the songs around the one playing, and not the order shuffle goes back to.
  it.each([['before', false], ['after', true]])("Play %s the page has asked what the phone has: the long shuffled queue stays whole", async (_when, ready) => {
    const all = Array.from({ length: 300 }, (_, i) => `q${i}`), own = [...all].reverse();
    Object.assign(server, { queue: all.map(sync), originalQueue: own.map(sync), currentIndex: 200, isShuffled: true });
    const state = kept('q200', all.slice(180), { shuffle: true });
    phone.state = state;
    if (!ready) phone.held = [];
    const page = openPage();
    await settled();
    phone.state = playing(state);
    emit('queueReplaced', phone.state.queue);
    await settled();
    for (const go of phone.held ?? []) go();
    phone.held = null;
    await settled();
    expect(queueOnServer()).toHaveLength(300);
    await signIn(page); // only now the server's queue
    await settled();
    expect([ids(), S().currentSongIndex, S().isPlaying, S().isShuffled]).toEqual([all, 200, true, true]);
    expect(S().originalQueue.map((x) => x.id)).toEqual(own);
    songEnds('q200', 'q201');
    await settled();
    expect([S().currentSongIndex, S().isPlaying]).toEqual([201, true]);
    expect(touched()).toEqual([]);
    expect([queueOnServer(), server.currentIndex, server.isPlaying]).toEqual([all, 201, true]);
    page.unmount();
  });
});
