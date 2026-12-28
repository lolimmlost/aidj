// @vitest-environment jsdom
/**
 * Where a song was when the app was closed. Swiping it away gives the page no time to say anything,
 * so the place has to be saved before. The page's own hook against the real server route, with the
 * steps of 2026-12-22 12:38 to 12:40: a song played a minute, was moved, and opened at 0:01.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

let row: Record<string, unknown> | undefined;
let signedIn = true;
vi.mock('@/lib/db', () => {
  const done = (value: unknown) => ({ then: (ok: (v: unknown) => unknown) => Promise.resolve(value).then(ok), returning: () => Promise.resolve([row]) });
  return { db: {
    select: () => { const q = { from: () => q, where: () => q, limit: () => Promise.resolve(row ? [{ ...row }] : []) }; return q; },
    update: () => ({ set: (v: object) => ({ where: () => { row = { ...row, ...v }; return done(undefined); } }) }),
    insert: () => ({ values: (v: object) => { const t0 = new Date(0); row = { queueUpdatedAt: t0, positionUpdatedAt: t0, playStateUpdatedAt: t0, updatedAt: t0, currentIndex: 0, ...v }; return done(undefined); } }),
  } };
});
vi.mock('@/lib/auth/auth', () => ({ auth: { api: { getSession: () => Promise.resolve(signedIn ? { user: { id: 'u1' } } : null) } } }));
vi.mock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
const sent = vi.hoisted(() => [] as Array<{ type: string; payload?: { currentPositionMs?: number } }>);
vi.mock('../../utils/websocket', () => ({
  createReconnectingWebSocket: () => ({ readyState: 1, send: (m: string) => { sent.push(JSON.parse(m)); }, close: () => {}, revive: () => {} }),
}));

import { useAudioStore } from '@/lib/stores/audio';
import { registerHandoffSeekApplier } from '@/lib/services/playback-handoff';
import { handleIncomingMessage, placePicked, usePlaybackSync } from '../usePlaybackSync';
import { Route } from '@/routes/api/playback/state';

const { GET, POST } = (Route.options as unknown as { server: { handlers: Record<'GET' | 'POST', (a: { request: Request }) => Promise<Response>> } }).server.handlers;
const song = (id: string) => ({ id, name: id, title: id, artist: 'A', albumId: '', duration: 300, track: 0 });
const S = () => useAudioStore.getState();
const settled = () => act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
let posts: Array<Record<string, unknown>>;
const placeSaves = () => posts.filter((b) => b.positionSongId !== undefined);

/** Opens the app: a page that has just loaded knows nothing but what the server says. */
async function open() {
  useAudioStore.setState(useAudioStore.getInitialState(), true);
  const page = renderHook(() => usePlaybackSync());
  await settled();
  return { swipeAway: () => page.unmount() }; // iOS ends it: no event, nothing sent
}
const plays = async (sec: number) => {
  for (let i = 0; i < sec; i++) {
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    act(() => S().setCurrentTime(S().currentTime + 1));
  }
  await settled();
};
/** The scrubber, as PlayerBar's seek and the native screens do it. */
const moveTo = async (sec: number) => { act(() => { S().setCurrentTime(sec); placePicked(); }); await settled(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(Date.parse('2026-12-22T20:38:40Z'));
  row = undefined; signedIn = true; posts = []; sent.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (url !== '/api/playback/state') return { ok: true, json: async () => ({}) };
    if (init?.method !== 'POST') return GET({ request: new Request('http://localhost/x') });
    posts.push(JSON.parse(init.body!));
    return POST({ request: new Request('http://localhost/x', { method: 'POST', body: init.body }) });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const start = async () => {
  const app = await open();
  act(() => { useAudioStore.setState({ playlist: ['s1', 's2'].map(song) as never, currentSongIndex: 0 }); S().setIsPlaying(true); });
  await settled();
  return app;
};

describe('the app closed while a song plays', () => {
  it('opens where you had moved it to, closed right after', async () => {
    const app = await start();
    await plays(3);
    await moveTo(180);
    app.swipeAway();
    await open();
    expect(S().playlist[S().currentSongIndex].id).toBe('s1');
    expect(S().currentTime).toBe(180);
  });

  it('opens where it had got to by itself, ten seconds back at most', async () => {
    const app = await start();
    await plays(72);
    app.swipeAway();
    await open();
    expect(S().currentTime).toBeGreaterThanOrEqual(61);
    expect(S().currentTime).toBeLessThanOrEqual(72);
  });

  it('opens at the last place of a drag, saved twice and not at each step', async () => {
    const app = await start();
    await plays(3);
    posts = [];
    for (let at = 20; at <= 200; at += 6) act(() => S().setCurrentTime(at));
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    await settled();
    expect(placeSaves().length).toBeLessThanOrEqual(2);
    app.swipeAway();
    await open();
    expect(S().currentTime).toBe(200);
  });

  it('opens where another device moved it to, and the player here went there', async () => {
    const seeks: unknown[] = [];
    const off = registerHandoffSeekApplier((r) => { seeks.push(r); return true; });
    const app = await start();
    await plays(3);
    sent.length = 0;
    act(() => handleIncomingMessage({ type: 'remote_command', payload: { action: 'seek', value: 180 } }, 'this-one'));
    await settled();
    expect(seeks).toEqual([{ songId: 's1', positionSec: 180 }]);
    expect(sent.filter((m) => m.type === 'state_update').at(-1)?.payload?.currentPositionMs).toBe(180_000);
    off();
    app.swipeAway();
    await open();
    expect(S().currentTime).toBe(180);
  });

  it('opens at the place it was moved to while paused', async () => {
    const app = await start();
    await plays(5);
    act(() => S().setIsPlaying(false));
    await settled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await moveTo(140);
    app.swipeAway();
    await open();
    expect(S().currentTime).toBe(140);
  });
});

describe('saving the place', () => {
  it('sends no queue, now and then, and nothing extra when a song starts', async () => {
    const app = await start();
    await plays(35);
    expect(placeSaves().length).toBe(3);
    expect(Object.keys(placeSaves()[0]).sort()).toEqual(['currentPositionMs', 'positionSongId', 'positionUpdatedAt']);
    posts = [];
    act(() => S().nextSong());
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await settled();
    expect(placeSaves()).toEqual([]);
    expect(row).toMatchObject({ currentIndex: 1, currentPositionMs: 0 });
    app.swipeAway();
  });

  it('tells the devices that follow this one where the song went', async () => {
    const app = await start();
    await plays(3);
    sent.length = 0;
    await moveTo(90);
    expect(sent.filter((m) => m.type === 'state_update').at(-1)?.payload?.currentPositionMs).toBe(90_000);
    app.swipeAway();
  });

  it('leaves the place alone while another device plays', async () => {
    const app = await start();
    await plays(3);
    act(() => { S().setIsPlaying(false); });
    await settled();
    act(() => S().setRemoteDevice({ deviceId: 'pc', deviceName: 'PC', isPlaying: true }));
    posts = [];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await moveTo(150);
    expect(posts).toEqual([]);
    app.swipeAway();
  });

  it('saves everything when the server has another song', async () => {
    const app = await start();
    await plays(3);
    row = { ...row, currentIndex: 1 }; // our last save never got there
    await moveTo(60);
    expect(posts.at(-1)).toMatchObject({ currentIndex: 0, currentPositionMs: 60_000 });
    app.swipeAway();
  });
});

describe('POST /api/playback/state with only a place', () => {
  const send = async (b: object) => { const r = await POST({ request: new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(b) }) }); return { status: r.status, body: await r.json() }; };
  const t = (sec: number) => new Date(Date.parse('2026-12-22T20:39:00Z') + sec * 1000).toISOString();
  beforeEach(() => { row = { userId: 'u1', queue: [song('s1'), song('s2')], currentIndex: 0, currentPositionMs: 1000, isPlaying: true, positionUpdatedAt: new Date(t(0)), queueUpdatedAt: new Date(t(0)), playStateUpdatedAt: new Date(t(0)), updatedAt: new Date(t(0)) }; });

  it('keeps it, and answers without the queue', async () => {
    expect(await send({ positionSongId: 's1', currentPositionMs: 5000.7, positionUpdatedAt: t(1) })).toEqual({ status: 200, body: { otherSong: false } });
    expect(row).toMatchObject({ currentPositionMs: 5000, currentIndex: 0, isPlaying: true });
  });
  it("doesn't put it on another song, nor over a newer place", async () => {
    expect((await send({ positionSongId: 's2', currentPositionMs: 5000, positionUpdatedAt: t(1) })).body).toEqual({ otherSong: true });
    await send({ positionSongId: 's1', currentPositionMs: 9000, positionUpdatedAt: t(-5) });
    expect(row).toMatchObject({ currentPositionMs: 1000 });
  });
  it.each([{ currentPositionMs: -1 }, { currentPositionMs: 'x' }, { positionUpdatedAt: 'x' }, { currentPositionMs: undefined }])('refuses %o', async (bad) => {
    expect((await send({ positionSongId: 's1', currentPositionMs: 5000, positionUpdatedAt: t(1), ...bad })).status).toBe(400);
    expect(row).toMatchObject({ currentPositionMs: 1000 });
  });
  it('asks who you are first', async () => {
    signedIn = false;
    expect((await send({ positionSongId: 's1', currentPositionMs: 5000, positionUpdatedAt: t(1) })).status).toBe(401);
    expect(row).toMatchObject({ currentPositionMs: 1000 });
  });
});
