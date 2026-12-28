import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Invites } from '../Invites';

let list: object[], emailed: boolean;
beforeEach(() => {
  list = [{ id: null, email: 'fixed@aidj.test', invitedAt: null, joinedAt: '2026-12-03T12:00:00Z' }];
  emailed = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const { email } = JSON.parse(String(init.body));
      if (email === 'ana@aidj.test') return Response.json({ message: 'There is an account with this email already.' }, { status: 409 });
      list = [{ id: 'i1', email, invitedAt: '2026-12-28T12:00:00Z', joinedAt: null }, ...list];
      return Response.json({ data: { emailed, link: 'https://aidj.test/signup?email=x' } });
    }
    if (init?.method === 'DELETE') { list = list.filter((i) => !url.endsWith(`id=${(i as { id: string }).id}`)); return Response.json({ data: {} }); }
    return Response.json({ data: { inviteOnly: true, invites: list } });
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Invites /></QueryClientProvider>);
});
afterEach(() => vi.unstubAllGlobals());

const invite = (email: string) => { fireEvent.change(screen.getByLabelText('Email address to invite'), { target: { value: email } }); fireEvent.click(screen.getByText('Invite')); };

it('invites somebody, gives the link, and takes it back', async () => {
  await screen.findByText('fixed@aidj.test');
  expect(screen.queryByText('Take back')).toBeNull();
  invite('bob@aidj.test');
  expect(await screen.findByText('https://aidj.test/signup?email=x')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('no mail was sent');
  fireEvent.click(await screen.findByLabelText('Take back the invite for bob@aidj.test'));
  await vi.waitFor(() => expect(screen.queryByText('bob@aidj.test')).toBeNull());
});

it('says why not', async () => {
  invite('ana@aidj.test');
  expect((await screen.findByRole('alert')).textContent).toBe('There is an account with this email already.');
});
