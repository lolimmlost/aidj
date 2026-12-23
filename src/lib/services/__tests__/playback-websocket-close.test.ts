/**
 * A connection closes: is the device gone? A phone whose network changes opens a new one, and the old one
 * closes just after. On 2026-12-22 at 13:07:25 and 13:12:26 every other device was told then that nobody
 * plays, while the phone played on.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { setupPlaybackWebSocket } from '../playback-websocket';

type Socket = EventEmitter & { readyState: number; sent: Array<{ type: string; payload?: Record<string, unknown> }>; send: (d: string) => void; close: () => void; terminate: () => void };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
let wss: EventEmitter & { clients: Set<unknown> };
let user = 0;
const cleared = vi.fn(async (_user: string, _device: string) => ({ cleared: true, playStateUpdatedAt: '2026-12-22T21:07:25.749Z' }));

async function open(deviceId: string, pageId?: string): Promise<Socket> {
  const ws: Socket = Object.assign(new EventEmitter(), {
    readyState: 1, sent: [] as Socket['sent'], send: (d: string) => { ws.sent.push(JSON.parse(d)); }, close: () => {}, terminate: () => {},
  });
  wss.clients.add(ws);
  wss.emit('connection', ws, {});
  await flush();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'sync_request', deviceId, pageId })));
  await flush();
  return ws;
}
const closes = async (ws: Socket) => { ws.readyState = 3; ws.emit('close'); await flush(); };
const toldNobodyPlays = (ws: Socket) => ws.sent.some((m) => m.type === 'state' && m.payload?.deviceId === null);

beforeEach(() => {
  vi.useFakeTimers();
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {});
  cleared.mockClear();
  wss = Object.assign(new EventEmitter(), { clients: new Set<unknown>() });
  const id = `u${user++}`;
  setupPlaybackWebSocket(wss as never, async () => id, cleared);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('the same page has a newer connection: the device is still there', async () => {
  const pc = await open('pc', 'jbzvhm');
  const old = await open('phone', 'tjq5qq');
  await open('phone', 'tjq5qq');
  await closes(old);
  expect(cleared).not.toHaveBeenCalled();
  expect(toldNobodyPlays(pc)).toBe(false);
});

it('and gone when that one closes too', async () => {
  const pc = await open('pc', 'jbzvhm');
  const old = await open('phone', 'tjq5qq');
  const newer = await open('phone', 'tjq5qq');
  await closes(old);
  await closes(newer);
  expect(cleared).toHaveBeenCalledTimes(1);
  expect(toldNobodyPlays(pc)).toBe(true);
});

it('another tab of the same browser is not the page that played', async () => {
  const phone = await open('phone', 'tjq5qq');
  const playing = await open('pc', 'aaaaaa');
  await open('pc', 'bbbbbb');
  await closes(playing);
  expect(cleared).toHaveBeenCalledTimes(1);
  expect(toldNobodyPlays(phone)).toBe(true);
});

it('a page that says nothing about itself, as an older app: gone, as before', async () => {
  const pc = await open('pc', 'jbzvhm');
  const old = await open('phone');
  await open('phone');
  await closes(old);
  expect(cleared).toHaveBeenCalledTimes(1);
  expect(toldNobodyPlays(pc)).toBe(true);
});
