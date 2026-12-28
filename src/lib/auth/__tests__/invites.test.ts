// @vitest-environment node
/** Sign-up by invitation through the real betterAuth with the options of auth.ts; the database is in memory. */
import { beforeEach, expect, it, vi } from 'vitest';

const mem = vi.hoisted(() => {
  process.env.INVITE_ONLY = 'true';
  process.env.INVITE_EMAILS = 'fixed@aidj.test';
  return { db: { user: [], session: [], account: [], verification: [], twoFactor: [] } as Record<string, never[]>, rows: [] as { id: string }[], broken: false };
});
vi.mock('@tanstack/react-start', () => ({ createServerOnlyFn: (fn: unknown) => fn }));
vi.mock('@tanstack/react-start/server', () => ({ setCookie: vi.fn() }));
vi.mock('~/env/server', () => ({ env: { VITE_BASE_URL: 'https://aidj.test', BETTER_AUTH_SECRET: 'only-for-this-test-0123456789abcdef' } }));
vi.mock('~/lib/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => { if (mem.broken) throw new Error('relation "invites" does not exist'); return mem.rows; } }) }) }) },
}));
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory');
  return { drizzleAdapter: () => memoryAdapter(mem.db) };
});
vi.mock('~/lib/email/auth-emails', () => ({ sendVerificationEmail: async () => ({ success: true }), sendPasswordResetEmail: vi.fn(), sendTwoFactorCodeEmail: vi.fn() }));

import { auth } from '../auth';
import { inviteLink, isEmail } from '../invites';

const signUp = async (email: string) => {
  const res = await auth.handler(new Request('https://aidj.test/api/auth/sign-up/email', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://aidj.test' }, body: JSON.stringify({ name: 'Bob', email, password: 'correct horse' }),
  }));
  return [res.status, (await res.json()).code];
};
beforeEach(() => { mem.rows = []; mem.broken = false; vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

it('lets in who an admin has invited, and nobody else', async () => {
  expect(await signUp('bob@aidj.test')).toEqual([403, 'INVITE_ONLY']);
  mem.rows = [{ id: 'i1' }];
  expect((await signUp('bob@aidj.test'))[0]).toBe(200);
});

it('goes on with the list in the settings when the table is not there yet', async () => {
  mem.broken = true;
  expect((await signUp('fixed@aidj.test'))[0]).toBe(200);
  expect(await signUp('cleo@aidj.test')).toEqual([403, 'INVITE_ONLY']);
});

it('knows an address, and makes a link of it', () => {
  expect(['a@b.co', 'a+b@c.d.org'].map(isEmail)).toEqual([true, true]);
  expect(['', 'a', 'a@b', 'a b@c.de', 'a@b.co, c@d.co', 'A <a@b.co>'].map(isEmail)).toEqual([false, false, false, false, false, false]);
  vi.stubEnv('VITE_BASE_URL', 'https://aidj.test/');
  expect(inviteLink('a+b@c.de')).toBe('https://aidj.test/signup?email=a%2Bb%40c.de');
  vi.unstubAllEnvs();
});
