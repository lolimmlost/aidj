/** Who plays, in the saved state: only a play that counts names its device. */
import { beforeEach, expect, it, vi } from 'vitest';

const row = vi.hoisted(() => ({ now: {} as Record<string, unknown> }));
vi.mock('../../../lib/auth/auth', () => ({ auth: { api: { getSession: async () => ({ user: { id: 'u1' } }) } } }));
vi.mock('../../../lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [row.now] }) }) }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: () => ({ returning: async () => { Object.assign(row.now, v); return [row.now]; } }) }) }),
  },
}));
vi.mock('@tanstack/react-router', () => ({ createFileRoute: () => (options: unknown) => ({ options }) }));
import { Route } from '../playback/state';

const post = async (body: Record<string, unknown>) => {
  const handlers = (Route as unknown as { options: { server: { handlers: { POST: (c: { request: Request }) => Promise<Response> } } } }).options.server.handlers;
  return (await handlers.POST({ request: new Request('http://x/api/playback/state', { method: 'POST', body: JSON.stringify(body) }) })).json();
};
const at = (sec: number) => new Date(Date.parse('2026-12-22T20:00:00Z') + sec * 1000).toISOString();

beforeEach(() => {
  row.now = { userId: 'u1', queue: [], originalQueue: [], currentIndex: 0, currentPositionMs: 0, isPlaying: true, volume: 0.5, isShuffled: false, activeDeviceId: 'phone', activeDeviceName: 'Phone', activeDeviceType: 'mobile',
    queueUpdatedAt: new Date(at(0)), positionUpdatedAt: new Date(at(20)), playStateUpdatedAt: new Date(at(20)), updatedAt: new Date(at(20)) };
});

it("a computer that hasn't heard yet that the phone took over saves its next song, not its name", async () => {
  const saved = await post({ queue: [{ id: 's2' }], currentIndex: 0, queueUpdatedAt: at(21), isPlaying: true, playStateUpdatedAt: at(1), deviceId: 'pc', deviceName: 'Computer', deviceType: 'desktop' });
  expect(saved).toMatchObject({ queue: [{ id: 's2' }], isPlaying: true, playStateUpdatedAt: at(20), activeDevice: { id: 'phone', name: 'Phone' } });
});

it('a play that counts does name it', async () => {
  const saved = await post({ isPlaying: true, playStateUpdatedAt: at(30), deviceId: 'pc', deviceName: 'Computer', deviceType: 'desktop' });
  expect(saved).toMatchObject({ isPlaying: true, playStateUpdatedAt: at(30), activeDevice: { id: 'pc', name: 'Computer', type: 'desktop' } });
});
