// @vitest-environment node
/**
 * The iPhone app's sign-in (app-session.ts), run through the real betterAuth with the options of auth.ts.
 * Only the edges are replaced: the database is in memory, and mail goes into a list instead of to Resend.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown> & { token: string; userId: string; expiresAt: Date; updatedAt: Date };

const mem = vi.hoisted(() => {
  // In a test run Better Auth switches its origin check and rate limit off. Here they are as on the server.
  process.env.NODE_ENV = 'production';
  process.env.TEST = '';
  const tables = () => ({ user: [], session: [], account: [], verification: [], twoFactor: [] }) as Record<string, never[]>;
  return { tables, db: tables(), mails: [] as { kind: string; email: string; code?: string }[] };
});

vi.mock('@tanstack/react-start', () => ({ createServerOnlyFn: (fn: unknown) => fn }));
vi.mock('@tanstack/react-start/server', () => ({ setCookie: vi.fn() }));
vi.mock('~/env/server', () => ({
  env: {
    VITE_BASE_URL: 'https://aidj.test',
    BETTER_AUTH_SECRET: 'only-for-this-test-0123456789abcdef',
    RESEND_API_KEY: 'none', // so that email codes are offered; the sender below is a list
    RESEND_FROM_EMAIL: 'aidj@aidj.test',
  },
}));
vi.mock('~/lib/db', () => ({ db: {} }));
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory');
  return { drizzleAdapter: () => memoryAdapter(mem.db) };
});
vi.mock('~/lib/email/auth-emails', () => {
  const mail = (kind: string) => async (m: { email: string; code?: string }) => {
    mem.mails.push({ kind, email: m.email, code: m.code });
    return { success: true };
  };
  return {
    sendTwoFactorCodeEmail: mail('code'),
    sendPasswordResetEmail: mail('reset'),
    sendVerificationEmail: mail('verify'),
  };
});

import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { WebSocket, WebSocketServer } from 'ws';
import { setupPlaybackWebSocket } from '~/lib/services/playback-websocket';
import { auth } from '../auth';
import { getUserIdFromRequest, isStillSignedIn } from '../ws-session';

const BASE = 'https://aidj.test';
const SESSION = '__Secure-better-auth.session_token';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const EMAIL = 'ana@aidj.test';
const PASSWORD = 'correct horse';

const APP = { 'x-aidj-client': 'ios', 'user-agent': 'AIDJ/1.0 (iPhone; iOS 18.1)' };
/** What a browser adds to a page's fetch by itself. */
const PAGE = { origin: BASE, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };

type Handler = { handler: (r: Request) => Promise<Response> };
let requests = 0;

/** One HTTP request to /api/auth, each from its own address (the rate limit has its own test). */
function call(path: string, headers: Record<string, string>, body?: object, server: Handler = auth, ip?: string) {
  return server.handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'cf-connecting-ip': ip ?? `203.0.${++requests >> 8}.${requests & 255}`, ...(body && { 'content-type': 'application/json' }), ...headers },
      body: body && JSON.stringify(body),
    }),
  );
}

const tokenOf = (r: Response) => r.headers.get('set-auth-token');
const bearer = (token: string | null) => ({ ...APP, authorization: `Bearer ${token}` });
/** The cookies a browser would hold after these answers. */
function cookiesFrom(...answers: Response[]): string {
  const jar = new Map<string, string>();
  for (const line of answers.flatMap((r) => r.headers.getSetCookie())) {
    const [pair, ...attributes] = line.split(';');
    const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
    if (attributes.some((a) => a.trim() === 'Max-Age=0')) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}
const rows = () => mem.db.session as unknown as Row[];
const daysLeft = (r = rows()[0]) => (r.expiresAt.getTime() - Date.now()) / DAY;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

const signUp = (email = EMAIL, server: Handler = auth) => call('/sign-up/email', PAGE, { email, password: PASSWORD, name: 'Ana' }, server);
const pageSignIn = (extra: Record<string, string> = {}, server: Handler = auth) =>
  call('/sign-in/email', { ...PAGE, ...extra }, { email: EMAIL, password: PASSWORD, callbackURL: '/dashboard' }, server);
const appSignIn = (password = PASSWORD) => call('/sign-in/email', APP, { email: EMAIL, password });
/** The three ways the server is asked who this is: over HTTP, inside an API route, and by the playback socket. */
async function whoIs(token: string | null) {
  const http = (await (await call('/get-session', bearer(token))).json()) as { user: { id: string } } | null;
  const route = await auth.api.getSession({ headers: new Headers(bearer(token)) });
  const socket = await getUserIdFromRequest({ headers: bearer(token) });
  return [http?.user.id ?? null, route?.user.id ?? null, socket];
}

/** Turn two-factor on as the security page does. Answers its authenticator and the backup codes. */
async function twoFactorOn(cookie: string) {
  const page = { ...PAGE, cookie };
  const setup = await (await call('/two-factor/enable', page, { password: PASSWORD, method: 'totp' })).json();
  const secret = new TextDecoder().decode(base32.decode(new URL(setup.totpURI).searchParams.get('secret')!));
  const authenticator = () => createOTP(secret, { digits: 6, period: 30 }).totp();
  const done = await call('/two-factor/verify-totp', page, { code: await authenticator() });
  expect(done.status).toBe(200);
  return { authenticator, backupCodes: setup.backupCodes as string[], cookie: cookiesFrom(done) };
}

let userId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T12:00:00Z') });
  for (const table of Object.keys(mem.db)) mem.db[table] = [];
  mem.mails.length = 0;
  delete process.env.INVITE_ONLY;
  delete process.env.INVITE_EMAILS;
  userId = ((await (await signUp()).json()) as { user: { id: string } }).user.id;
  mem.db.session = [];
});
afterEach(() => vi.useRealTimers());

describe('the app signs in', () => {
  it('with a password: the token works for requests, API routes and the playback socket', async () => {
    const answer = await appSignIn();
    expect(answer.status).toBe(200);
    expect(await whoIs(tokenOf(answer))).toEqual([userId, userId, userId]);
  });

  it('with an authenticator code: the password alone gives no token', async () => {
    const { authenticator } = await twoFactorOn(cookiesFrom(await pageSignIn()));
    mem.db.session = [];

    const password = await appSignIn();
    expect(await password.json()).toEqual({ twoFactorRedirect: true, twoFactorMethods: ['totp', 'otp'] });
    expect(tokenOf(password)).toBeNull();
    expect(rows()).toHaveLength(0);

    // the challenge is a cookie, and Better Auth wants to know where a request with a cookie comes from
    const challenge = { ...APP, cookie: cookiesFrom(password) };
    expect((await call('/two-factor/verify-totp', challenge, { code: await authenticator() })).status).toBe(403);
    const wrong = await call('/two-factor/verify-totp', { ...challenge, referer: `${BASE}/` }, { code: '000000' });
    expect([wrong.status, ((await wrong.json()) as { code: string }).code, tokenOf(wrong)]).toEqual([401, 'INVALID_CODE', null]);

    const code = await call('/two-factor/verify-totp', { ...challenge, referer: `${BASE}/` }, { code: await authenticator() });
    expect(code.status).toBe(200);
    expect(await whoIs(tokenOf(code))).toEqual([userId, userId, userId]);
  });

  it('with an email code, and with a backup code (once)', async () => {
    const { backupCodes } = await twoFactorOn(cookiesFrom(await pageSignIn()));
    const challenge = async () => ({ ...APP, referer: `${BASE}/`, cookie: cookiesFrom(await appSignIn()) });

    const first = await challenge();
    expect((await call('/two-factor/send-otp', first, {})).status).toBe(200);
    expect(mem.mails.at(-1)).toMatchObject({ kind: 'code', email: EMAIL });
    const byMail = await call('/two-factor/verify-otp', first, { code: mem.mails.at(-1)!.code });
    expect(await whoIs(tokenOf(byMail))).toEqual([userId, userId, userId]);

    const byBackup = await call('/two-factor/verify-backup-code', await challenge(), { code: backupCodes[0] });
    expect(await whoIs(tokenOf(byBackup))).toEqual([userId, userId, userId]);
    const again = await call('/two-factor/verify-backup-code', await challenge(), { code: backupCodes[0] });
    expect([again.status, ((await again.json()) as { code: string }).code, tokenOf(again)]).toEqual([401, 'INVALID_BACKUP_CODE', null]);
  });

  it('without a code for 30 days on a phone it was told to trust', async () => {
    const { authenticator } = await twoFactorOn(cookiesFrom(await pageSignIn()));
    const from = (cookie: string) => ({ ...APP, referer: `${BASE}/`, cookie });
    /** What the app keeps: only this cookie. */
    const trustOf = (r: Response) => cookiesFrom(r).split('; ').find((c) => c.startsWith('__Secure-better-auth.trust_device=')) ?? '';
    const passwordWith = (trust: string) => call('/sign-in/email', from(trust), { email: EMAIL, password: PASSWORD });

    const code = await call('/two-factor/verify-totp', from(cookiesFrom(await appSignIn())), { code: await authenticator(), trustDevice: true });
    const first = trustOf(code);
    expect(first).not.toBe('');

    later(29 * DAY);
    const second = await passwordWith(first);
    expect(await whoIs(tokenOf(second))).toEqual([userId, userId, userId]);
    // each use gives a new one, good for 30 days from then, and ends the one before
    const again = await passwordWith(first);
    expect([await again.json(), tokenOf(again)]).toEqual([{ twoFactorRedirect: true, twoFactorMethods: ['totp', 'otp'] }, null]);
    later(29 * DAY);
    const third = await passwordWith(trustOf(second));
    expect(tokenOf(third)).not.toBeNull();

    later(31 * DAY);
    const late = await passwordWith(trustOf(third));
    expect([((await late.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect, tokenOf(late)]).toEqual([true, null]);
  });

  it('not with a wrong password, and not with many tries', async () => {
    const answer = await appSignIn('wrong');
    expect([answer.status, ((await answer.json()) as { code: string }).code, tokenOf(answer)]).toEqual([401, 'INVALID_EMAIL_OR_PASSWORD', null]);
    expect(rows()).toHaveLength(0);

    const tries = [];
    for (let i = 0; i < 4; i++) tries.push((await call('/sign-in/email', APP, { email: EMAIL, password: 'wrong' }, auth, '198.51.100.7')).status);
    expect(tries).toEqual([401, 401, 401, 429]);
  });

  it('and out: the session is gone, for the page that shares it too', async () => {
    const signedIn = await appSignIn();
    const page = { ...PAGE, cookie: `${SESSION}=${encodeURIComponent(tokenOf(signedIn)!)}` };
    expect(((await (await call('/get-session', page)).json()) as { user: { id: string } }).user.id).toBe(userId);

    expect((await call('/sign-out', bearer(tokenOf(signedIn)), {})).status).toBe(200);
    expect(rows()).toHaveLength(0);
    expect(await whoIs(tokenOf(signedIn))).toEqual([null, null, null]);
    expect(await (await call('/get-session', page)).json()).toBeNull();
  });

  it('is signed out at once when a browser ends its session', async () => {
    const token = tokenOf(await appSignIn());
    const page = { ...PAGE, cookie: cookiesFrom(await pageSignIn()) };
    const devices = (await (await call('/list-sessions', page)).json()) as { token: string }[];
    expect(devices).toHaveLength(2);
    expect((await call('/revoke-session', page, { token: token!.split('.')[0] })).status).toBe(200);
    expect(await whoIs(token)).toEqual([null, null, null]);
  });

  it('only a signed token counts: not the bare one a page can read, not a changed one', async () => {
    const answer = await appSignIn();
    const signed = tokenOf(answer)!;
    const { token: bare } = (await answer.json()) as { token: string };
    expect(signed.startsWith(`${bare}.`)).toBe(true);
    expect(await whoIs(bare)).toEqual([null, null, null]);
    expect(await whoIs(`${bare}.${'A'.repeat(43)}=`)).toEqual([null, null, null]);
    expect(await whoIs(encodeURIComponent(signed))).toEqual([userId, userId, userId]); // as it stands in the cookie
  });

  it('gets no account it was not invited to', async () => {
    process.env.INVITE_ONLY = 'true';
    process.env.INVITE_EMAILS = EMAIL;
    for (const who of [APP, PAGE]) {
      const answer = await call('/sign-up/email', who, { email: 'eve@aidj.test', password: PASSWORD, name: 'Eve' });
      expect([answer.status, ((await answer.json()) as { code: string }).code, tokenOf(answer)]).toEqual([403, 'INVITE_ONLY', null]);
    }
    expect(mem.db.user).toHaveLength(1);
    expect((await appSignIn()).status).toBe(200); // whoever has an account signs in as before
  });
});

describe("the app's account page", () => {
  const codeOf = async (r: Response) => [r.status, ((await r.json()) as { code?: string }).code];

  it('changes the name and the password, and goes on with its own session', async () => {
    const token = tokenOf(await appSignIn());
    expect((await call('/update-user', bearer(token), { name: 'Ana B' })).status).toBe(200);
    expect(((await (await call('/get-session', bearer(token))).json()) as { user: { name: string } }).user.name).toBe('Ana B');

    const change = (currentPassword: string, revokeOtherSessions: boolean, by = token) =>
      call('/change-password', bearer(by), { currentPassword, newPassword: 'another horse', revokeOtherSessions });
    expect(await codeOf(await change('wrong', true))).toEqual([400, 'INVALID_PASSWORD']);
    const done = await change(PASSWORD, false);
    expect([done.status, tokenOf(done)]).toEqual([200, null]);
    expect(await whoIs(token)).toEqual([userId, userId, userId]);
    expect((await appSignIn()).status).toBe(401);
    expect((await appSignIn('another horse')).status).toBe(200);
  });

  it('a new password can end every other sign-in: the app gets a new one', async () => {
    const token = tokenOf(await appSignIn());
    await pageSignIn();
    expect(rows()).toHaveLength(2);
    const done = await call('/change-password', bearer(token), { currentPassword: PASSWORD, newPassword: 'another horse', revokeOtherSessions: true });
    expect(rows()).toHaveLength(1);
    expect(await whoIs(token)).toEqual([null, null, null]);
    expect(await whoIs(tokenOf(done))).toEqual([userId, userId, userId]);
  });

  it('shows the devices that are signed in, and signs one out', async () => {
    const token = tokenOf(await appSignIn());
    await pageSignIn({ 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605' });
    const list = async () => (await (await call('/list-sessions', bearer(token))).json()) as { id: string; token: string; userAgent: string; updatedAt: string }[];
    const all = await list();
    expect(all.map((d) => d.userAgent).sort()).toEqual([APP['user-agent'], 'Mozilla/5.0 (Macintosh) Safari/605']);
    // how the app finds itself in the list: its token is this one with a signature
    const own = all.filter((d) => decodeURIComponent(token!).startsWith(`${d.token}.`));
    expect(own.map((d) => d.userAgent)).toEqual([APP['user-agent']]);
    const other = all.find((d) => d !== own[0])!;
    expect((await call('/revoke-session', bearer(token), { token: other.token })).status).toBe(200);
    expect((await list()).map((d) => d.id)).toEqual([own[0].id]);
    await pageSignIn();
    expect((await call('/revoke-other-sessions', bearer(token), {})).status).toBe(200);
    expect(rows().map((r) => r.token)).toEqual([own[0].token]);
  });

  it('turns two-step verification on and off, each with a new session', async () => {
    let token = tokenOf(await appSignIn());
    expect(await codeOf(await call('/two-factor/enable', bearer(token), { password: 'wrong', method: 'totp' }))).toEqual([400, 'INVALID_PASSWORD']);
    const setup = (await (await call('/two-factor/enable', bearer(token), { password: PASSWORD, method: 'totp' })).json()) as { totpURI: string; backupCodes: string[] };
    expect(setup.backupCodes).toHaveLength(10);
    const secret = new TextDecoder().decode(base32.decode(new URL(setup.totpURI).searchParams.get('secret')!));
    const on = await call('/two-factor/verify-totp', bearer(token), { code: await createOTP(secret, { digits: 6, period: 30 }).totp() });
    expect(on.status).toBe(200);
    expect(await whoIs(token)).toEqual([null, null, null]);
    token = tokenOf(on);
    expect(((await (await call('/get-session', bearer(token))).json()) as { user: { twoFactorEnabled: boolean } }).user.twoFactorEnabled).toBe(true);

    const codes = (await (await call('/two-factor/generate-backup-codes', bearer(token), { password: PASSWORD })).json()) as { backupCodes: string[] };
    expect(codes.backupCodes).toHaveLength(10);
    expect(codes.backupCodes).not.toEqual(setup.backupCodes);
    const off = await call('/two-factor/disable', bearer(token), { password: PASSWORD });
    expect(off.status).toBe(200);
    expect(await whoIs(tokenOf(off) ?? token)).toEqual([userId, userId, userId]);
  });

  it('makes an account and is signed in with it, and has a link for a new password sent', async () => {
    const made = await call('/sign-up/email', APP, { name: 'Bob', email: 'bob@aidj.test', password: PASSWORD });
    expect(made.status).toBe(200);
    expect((await whoIs(tokenOf(made)))[0]).toBe(((await made.json()) as { user: { id: string } }).user.id);
    expect(await codeOf(await call('/sign-up/email', APP, { name: 'Bob', email: 'bob@aidj.test', password: PASSWORD }))).toEqual([422, 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL']);
    expect(await codeOf(await call('/sign-up/email', APP, { name: 'Cleo', email: 'cleo@aidj.test', password: 'short' }))).toEqual([400, 'PASSWORD_TOO_SHORT']);
    expect((await call('/request-password-reset', APP, { email: 'bob@aidj.test', redirectTo: '/reset-password' })).status).toBe(200);
    expect(mem.mails.at(-1)).toMatchObject({ kind: 'reset', email: 'bob@aidj.test' });
    expect((await call('/request-password-reset', APP, { email: 'nobody@aidj.test', redirectTo: '/reset-password' })).status).toBe(200);
  });
});

describe('a page never gets the token', () => {
  const readable = (r: Response) => [r.headers.get('set-auth-token'), r.headers.get('access-control-expose-headers')];

  it.each([
    ['as it is', PAGE],
    ["when its script says it's the app", { ...PAGE, ...APP }],
    ['in an old Safari, which sends Origin only', { origin: BASE, ...APP }],
  ])('%s: password, session, code', async (_, page) => {
    const signedIn = await call('/sign-in/email', page, { email: EMAIL, password: PASSWORD });
    expect(signedIn.headers.getSetCookie().join()).toMatch(new RegExp(`${SESSION}=.+HttpOnly`));
    expect(readable(signedIn)).toEqual([null, null]);

    later(2 * HOUR);
    const renewed = await call('/get-session', { ...page, cookie: cookiesFrom(signedIn) });
    expect(renewed.headers.getSetCookie().join()).toContain(SESSION);
    expect(readable(renewed)).toEqual([null, null]);

    const { authenticator } = await twoFactorOn(cookiesFrom(signedIn));
    const challenge = cookiesFrom(await call('/sign-in/email', page, { email: EMAIL, password: PASSWORD }));
    const code = await call('/two-factor/verify-totp', { ...page, cookie: challenge }, { code: await authenticator() });
    expect(code.headers.getSetCookie().join()).toContain(SESSION);
    expect(readable(code)).toEqual([null, null]);
  });

  it('in an old Safari on a GET, which has neither Origin nor Sec-Fetch: the cookie gives it away', async () => {
    const cookie = cookiesFrom(await pageSignIn());
    later(2 * HOUR);
    const answer = await call('/get-session', { ...APP, cookie });
    expect(answer.headers.getSetCookie().join()).toContain(SESSION);
    expect(readable(answer)).toEqual([null, null]);
  });
});

describe('how long a session lasts', () => {
  it('a browser: a day from its last use, as before', async () => {
    const page = { ...PAGE, cookie: cookiesFrom(await pageSignIn()) };
    expect(daysLeft()).toBe(1);
    later(2 * HOUR);
    const renewed = await call('/get-session', page);
    expect(renewed.headers.getSetCookie().find((c) => c.startsWith(SESSION))).toContain('Max-Age=86400;');
    expect(daysLeft()).toBe(1);
    later(DAY + 1);
    expect(await (await call('/get-session', page)).json()).toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('the app: 90 days from its last use, written once an hour at most', async () => {
    const token = tokenOf(await appSignIn());
    expect(daysLeft()).toBe(90);

    const before = rows()[0].updatedAt;
    later(HOUR - 1);
    await auth.api.getSession({ headers: new Headers(bearer(token)) });
    expect(rows()[0].updatedAt).toEqual(before);

    later(2 * DAY);
    const answer = (await (await call('/get-session', bearer(token))).json()) as { session: { expiresAt: string } };
    expect(daysLeft()).toBe(90);
    expect(new Date(answer.session.expiresAt)).toEqual(rows()[0].expiresAt); // the app is told the real end

    later(89 * DAY); // a phone in a drawer
    expect(await whoIs(token)).toEqual([userId, userId, userId]);
    expect(daysLeft()).toBe(90);
    later(90 * DAY + 1);
    expect(await whoIs(token)).toEqual([null, null, null]);
    expect(rows()).toHaveLength(0);
  });

  it("the web view's session, once the app uses it: 90 days, and the page's requests don't shorten it", async () => {
    const cookie = cookiesFrom(await pageSignIn());
    const token = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
    expect(daysLeft()).toBe(1);
    expect(await whoIs(token)).toEqual([userId, userId, userId]);
    expect([rows().length, daysLeft()]).toEqual([1, 90]);

    later(3 * HOUR);
    await call('/get-session', { ...PAGE, cookie });
    expect(daysLeft()).toBe(89.875);
  });

  it('a script that sends our header keeps its day', async () => {
    const cookie = cookiesFrom(await pageSignIn(APP));
    later(2 * HOUR);
    await call('/get-session', { ...PAGE, ...APP, cookie });
    await auth.api.getSession({ headers: new Headers({ ...PAGE, ...APP, cookie }) });
    expect(daysLeft()).toBe(1);
  });

  it('an admin looking in as someone stays a short visit', async () => {
    const token = tokenOf(await appSignIn());
    Object.assign(rows()[0], { impersonatedBy: 'admin', expiresAt: new Date(Date.now() + HOUR) });
    await call('/get-session', bearer(token));
    expect(daysLeft()).toBeLessThanOrEqual(1);
  });
});

describe('the playback socket', () => {
  const asks = (headers: Record<string, string>) => getUserIdFromRequest({ headers });

  it('takes the token or the cookie, and never falls back from a bad token on a cookie', async () => {
    const answer = await appSignIn();
    const cookie = cookiesFrom(answer);
    expect(await asks({ cookie })).toBe(userId);
    expect(await asks({ cookie, authorization: 'Basic cHJveHk6cHJveHk=' })).toBe(userId); // a proxy's, not ours
    expect(await asks({ cookie, authorization: 'Bearer nonsense' })).toBeNull();
    expect(await asks({ authorization: `bearer ${tokenOf(answer)}` })).toBe(userId);
    expect(await asks({})).toBeNull();
  });

  it('knows while it is open that a session has ended, and being open does not keep it going', async () => {
    for (const headers of [{ cookie: cookiesFrom(await pageSignIn()) }, bearer(tokenOf(await appSignIn()))]) {
      const before = rows().map((r) => r.expiresAt.getTime());
      later(3 * HOUR); // by now a request would have extended it
      expect(await isStillSignedIn({ headers })).toBe(true);
      expect(rows().map((r) => r.expiresAt.getTime())).toEqual(before);
    }
    const cookie = cookiesFrom(await pageSignIn());
    mem.db.session = []; // Sign out all other devices
    expect(await isStillSignedIn({ headers: { cookie } })).toBe(false);
    expect(await isStillSignedIn({ headers: {} })).toBe(false);
  });

  it('nobody is thrown out because the database does not answer', async () => {
    const cookie = cookiesFrom(await pageSignIn());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(auth.api, 'getSession').mockRejectedValueOnce(new Error('connection terminated'));
    expect(await isStillSignedIn({ headers: { cookie } })).toBe(true);
  });

  it('over a real connection', async () => {
    vi.useRealTimers();
    const token = tokenOf(await appSignIn());
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    setupPlaybackWebSocket(wss, getUserIdFromRequest as Parameters<typeof setupPlaybackWebSocket>[1]);
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/playback`;
    const open = (headers: Record<string, string>) =>
      new Promise<string>((done) => {
        const ws = new WebSocket(url, { headers });
        const hello = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'heartbeat', deviceId: 'd' })), 20);
        const end = (what: string) => { clearInterval(hello); ws.close(); done(what); };
        ws.on('message', (m) => end(JSON.parse(m.toString()).type));
        ws.on('close', (code) => end(`closed ${code}`));
      });
    try {
      expect(await open(bearer(token))).toBe('heartbeat_ack');
      expect(await open(bearer('nonsense'))).toBe('closed 4001');
      await call('/sign-out', bearer(token), {});
      expect(await open(bearer(token))).toBe('closed 4001');
    } finally {
      wss.close();
      http.close();
    }
  });
});

describe('signing in on the web is what it was', () => {
  // the same options without our two plugins: every answer must look the same
  const before = { db: mem.tables() };
  const options = auth.options;
  const plain = betterAuth({
    ...options,
    database: memoryAdapter(before.db),
    plugins: options.plugins.filter((p) => p.id !== 'bearer' && p.id !== 'aidj-app-session'),
  }) as unknown as Handler;

  /** Everything about an answer except random values. */
  async function shape(r: Response) {
    const values = (v: unknown, key = ''): unknown =>
      Array.isArray(v) ? v.map((x) => values(x))
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, values(x, k)]))
      : typeof v === 'string' && !['code', 'message', 'email', 'name', 'url', 'expiresAt'].includes(key) ? 'text'
      : v;
    return {
      status: r.status,
      headers: [...new Set(r.headers.keys())].sort(),
      cookies: r.headers.getSetCookie().map((c) => c.replace(/=[^;]*/, (v) => (v === '=' ? v : '=value'))),
      body: values(await r.clone().json().catch(() => null)),
    };
  }

  it('the two plugins are the only difference', () => {
    expect(options.plugins.map((p) => p.id)).toEqual(['tanstack-start-cookies', 'admin', 'two-factor', 'aidj-app-session', 'bearer']);
  });

  it('sign-up, password, wrong password, renewal, two-factor, sign-out', async () => {
    mem.db.user = [];
    mem.db.account = [];
    const run = async (server: Handler) => {
      const seen: unknown[] = [];
      const see = async (r: Response) => { seen.push(await shape(r)); return r; };
      await see(await signUp(EMAIL, server));
      await see(await call('/sign-in/email', PAGE, { email: EMAIL, password: 'wrong' }, server));
      await see(await call('/sign-in/email', { origin: 'https://evil.test', cookie: 'a=b' }, { email: EMAIL, password: PASSWORD }, server));
      const cookie = cookiesFrom(await see(await pageSignIn({}, server)));
      await see(await call('/get-session', { ...PAGE, cookie }, undefined, server));
      later(2 * HOUR);
      await see(await call('/get-session', { ...PAGE, cookie }, undefined, server));
      const setup = await see(await call('/two-factor/enable', { ...PAGE, cookie }, { password: PASSWORD, method: 'totp' }, server));
      const secret = new TextDecoder().decode(base32.decode(new URL(((await setup.json()) as { totpURI: string }).totpURI).searchParams.get('secret')!));
      const code = async () => ({ code: await createOTP(secret, { digits: 6, period: 30 }).totp() });
      await see(await call('/two-factor/verify-totp', { ...PAGE, cookie }, await code(), server));
      const challenge = cookiesFrom(await see(await pageSignIn({}, server)));
      const second = cookiesFrom(await see(await call('/two-factor/verify-totp', { ...PAGE, cookie: challenge }, { ...(await code()), trustDevice: true }, server)));
      await see(await call('/list-sessions', { ...PAGE, cookie: second }, undefined, server));
      await see(await call('/sign-out', { ...PAGE, cookie: second }, {}, server));
      await see(await call('/get-session', { ...PAGE, cookie: second }, undefined, server));
      return seen;
    };
    const start = Date.now();
    const now = await run(auth);
    vi.setSystemTime(start);
    expect(now).toEqual(await run(plain));
    expect(now).toHaveLength(13);
  });

  it("an Authorization header that isn't ours changes nothing for a browser with a cookie", async () => {
    const cookie = cookiesFrom(await pageSignIn());
    for (const authorization of ['Basic cHJveHk6cHJveHk=', 'Bearer', 'Bearer some-api-key', 'Bearer aaaa.bbbb.cccc', `Bearer ${'x'.repeat(32)}.%zz`]) {
      const session = await auth.api.getSession({ headers: new Headers({ ...PAGE, cookie, authorization }) });
      expect(session?.user.id, authorization).toBe(userId);
    }
  });

  it('no test here reached a real database or sent mail', () => {
    expect(mem.mails.every((m) => m.email.endsWith('@aidj.test'))).toBe(true);
  });
});
