import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getSession: vi.fn(), addInvite: vi.fn(), removeInvite: vi.fn(), listInvites: vi.fn(), send: vi.fn() }));
vi.mock('~/lib/auth/auth', () => ({ auth: { api: { getSession: m.getSession } } }));
vi.mock('~/lib/db', () => ({ db: {} }));
vi.mock('~/lib/auth/invites', async (real) => ({ ...(await real<object>()), addInvite: m.addInvite, removeInvite: m.removeInvite, listInvites: m.listInvites }));
vi.mock('~/lib/email/auth-emails', () => ({ sendInviteEmail: m.send }));

import { DELETE, GET, POST } from '../invites';

const url = 'http://x/api/admin/invites';
const post = (body: unknown, type = 'application/json') => POST({ request: new Request(url, { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) }) });
beforeEach(() => {
  vi.resetAllMocks();
  m.getSession.mockResolvedValue({ user: { id: 'u1', name: 'Ana', role: 'admin' } });
  m.addInvite.mockResolvedValue(true);
  m.send.mockResolvedValue({ success: true });
});

describe('invites route', () => {
  it('is for admins only', async () => {
    const all = async () => [(await GET({ request: new Request(url) })).status, (await post({ email: 'a@b.co' })).status, (await DELETE({ request: new Request(`${url}?id=1`, { method: 'DELETE' }) })).status];
    m.getSession.mockResolvedValue({ user: { id: 'u2', role: 'user' } });
    expect(await all()).toEqual([403, 403, 403]);
    m.getSession.mockResolvedValue(null);
    expect(await all()).toEqual([401, 401, 401]);
    expect(m.addInvite).not.toHaveBeenCalled();
    expect(m.removeInvite).not.toHaveBeenCalled();
  });

  it('invites an address and mails the link', async () => {
    const res = await post({ email: ' Bob@AIDJ.test ' });
    expect(m.addInvite).toHaveBeenCalledWith('bob@aidj.test', 'u1');
    expect(m.send).toHaveBeenCalledWith({ email: 'bob@aidj.test', from: 'Ana', link: expect.stringContaining('/signup?email=bob%40aidj.test') });
    expect((await res.json()).data).toMatchObject({ emailed: true });
  });

  it('says so when no mail went out', async () => {
    m.send.mockResolvedValue({ success: false });
    expect((await (await post({ email: 'bob@aidj.test' })).json()).data).toMatchObject({ emailed: false, link: expect.any(String) });
  });

  it('refuses what is no address, who has an account, and a form of another site', async () => {
    expect((await post({ email: 'bob' })).status).toBe(400);
    expect((await post({ email: 'bob@aidj.test' }, 'text/plain')).status).toBe(415);
    m.addInvite.mockResolvedValue(false);
    expect((await post({ email: 'bob@aidj.test' })).status).toBe(409);
    expect(m.send).not.toHaveBeenCalled();
  });
});
