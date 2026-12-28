/** Admin page: who may create an account while sign-up is by invitation. The iPhone app has the same in Settings > Account. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface Invite { id: string | null; email: string; invitedAt: string | null; joinedAt: string | null }

async function ask<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/admin/invites${path}`, { credentials: 'include', ...init });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.message ?? `The server refused this (${res.status}).`);
  return body.data;
}

const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export function Invites() {
  const client = useQueryClient();
  const [email, setEmail] = useState('');
  const list = useQuery({ queryKey: ['admin-invites'], queryFn: () => ask<{ inviteOnly: boolean; invites: Invite[] }>('') });
  const again = () => client.invalidateQueries({ queryKey: ['admin-invites'] });
  const invite = useMutation({
    mutationFn: (to: string) => ask<{ emailed: boolean; link: string }>('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: to }) }),
    onSuccess: () => { setEmail(''); return again(); },
  });
  const remove = useMutation({ mutationFn: (id: string) => ask(`?id=${encodeURIComponent(id)}`, { method: 'DELETE' }), onSuccess: again });
  const problem = invite.error ?? remove.error ?? list.error;

  return (
    <Card className="overflow-hidden">
      <div className="px-4 sm:px-6 py-4 border-b border-border space-y-3">
        <h2 className="font-semibold text-sm">Invites</h2>
        {list.data && !list.data.inviteOnly && (
          <p className="text-sm text-muted-foreground">Right now anybody can create an account. Invites count once INVITE_ONLY is on in the server&apos;s settings.</p>
        )}
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); remove.reset(); if (email.trim()) invite.mutate(email); }}>
          <Input type="email" aria-label="Email address to invite" placeholder="Email address" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <Button type="submit" disabled={invite.isPending}>Invite</Button>
        </form>
        {problem && <p role="alert" className="text-sm text-destructive">{problem.message}</p>}
        {invite.data && !problem && (
          <p role="status" className="text-sm break-all">
            {invite.data.emailed ? 'Invited, and the link is in their mail: ' : 'Invited, but no mail was sent. Send them this link: '}
            <span className="font-mono text-xs select-all">{invite.data.link}</span>
          </p>
        )}
      </div>
      <ul>
        {list.data?.invites.length === 0 && <li className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">Nobody is invited yet.</li>}
        {list.data?.invites.map((i) => (
          <li key={i.email} className="flex items-center gap-3 px-4 sm:px-6 py-3 border-b border-border/50 text-sm">
            <span className="flex-1 min-w-0">
              <span className="block truncate">{i.email}</span>
              <span className="text-xs text-muted-foreground">
                {i.joinedAt ? `Joined ${day(i.joinedAt)}` : i.invitedAt ? `Invited ${day(i.invitedAt)}` : "Invited in the server's settings"}
              </span>
            </span>
            {i.id && !i.joinedAt && (
              <Button variant="ghost" size="sm" aria-label={`Take back the invite for ${i.email}`} disabled={remove.isPending} onClick={() => { invite.reset(); remove.mutate(i.id!); }}>Take back</Button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
