// @vitest-environment node
/** One tap into the demo, through the real betterAuth: the page gets its cookie, the iPhone app its token. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mem = vi.hoisted(() => {
  process.env.VITE_DEMO_MODE = 'true';
  const tables = () => ({ user: [], session: [], account: [], verification: [], twoFactor: [] }) as Record<string, Record<string, unknown>[]>;
  return { tables, db: tables() };
});

vi.mock('@tanstack/react-start', () => ({ createServerOnlyFn: (fn: unknown) => fn }));
vi.mock('@tanstack/react-start/server', () => ({ setCookie: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ createFileRoute: () => (options: unknown) => ({ options }) }));
vi.mock('~/env/server', () => ({
  env: { VITE_BASE_URL: 'https://demo.aidj.test', BETTER_AUTH_SECRET: 'only-for-this-test-0123456789abcdef' },
}));
vi.mock('~/lib/db', () => ({ db: {} }));
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory');
  return { drizzleAdapter: () => memoryAdapter(mem.db) };
});
vi.mock('~/lib/email/auth-emails', () => ({}));
let n = 0;
vi.mock('~/lib/demo/guest-accounts', () => ({
  guestCapReached: async () => false,
  newGuestIdentity: () => ({ email: `guest-${++n}@guest.aidj-demo.invalid`, password: 'never shown to anyone', name: `Guest ${n}` }),
  seedGuestLibrary: async () => {},
}));

import { auth } from '~/lib/auth/auth';
import { Route } from '~/routes/api/demo/guest';

const DAY = 24 * 60 * 60 * 1000;
const APP = { 'x-aidj-client': 'ios', 'user-agent': 'AIDJ/1.0 (iPhone; iOS 18.1)' };
const PAGE = { origin: 'https://demo.aidj.test', 'sec-fetch-site': 'same-origin' };
const { POST } = (Route.options as unknown as { server: { handlers: { POST: (c: { request: Request }) => Promise<Response> } } }).server.handlers;
const tap = (headers: Record<string, string>) => POST({ request: new Request('https://demo.aidj.test/api/demo/guest', { method: 'POST', headers }) });
const daysLeft = () => ((mem.db.session.at(-1)!.expiresAt as Date).getTime() - Date.now()) / DAY;

beforeEach(() => Object.assign(mem.db, mem.tables()));

describe('POST /api/demo/guest', () => {
  it('gives the app a token that works, for 90 days, and no cookie', async () => {
    const res = await tap(APP);
    expect(res.status).toBe(200);
    const token = res.headers.get('set-auth-token');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect((await res.json()).user).toMatchObject({ name: `Guest ${n}` });
    const session = await auth.api.getSession({ headers: new Headers({ ...APP, authorization: `Bearer ${token}` }) });
    expect(session?.user.email).toBe(`guest-${n}@guest.aidj-demo.invalid`);
    expect(daysLeft()).toBeGreaterThan(89);
  });

  it('gives a page its cookie for a day, and never the token', async () => {
    for (const headers of [PAGE, { ...PAGE, ...APP }]) {
      const res = await tap(headers);
      expect(res.status).toBe(200);
      expect(res.headers.has('set-auth-token')).toBe(false);
      expect(res.headers.getSetCookie().join()).toContain('session_token=');
      expect(await res.json()).toEqual({ ok: true });
      expect(daysLeft()).toBeLessThan(1.1);
    }
  });

  it('is a page of another site: refused', async () => {
    expect((await tap({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(mem.db.user).toHaveLength(0);
  });
});
