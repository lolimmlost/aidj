/**
 * Transition Lab flight recorder sink: the Lab ships its event log here (batched, and by
 * sendBeacon as a page goes away) and it lands in the server log as `🎛️ [LAB <page>] …`, so a set
 * that dies on a phone can be read back from `docker logs`. Admin only, like the Lab, except in the
 * public demo: there guests send theirs too (the page log and boot watchdog share this sink), so a
 * visitor's failed launch or silent player can be read back. Their lines carry the guest's name and a
 * budget per guest, so a public visitor can't flood the log.
 */
import { createFileRoute } from '@tanstack/react-router';
import { auth } from '~/lib/auth/auth';
import { isDemoMode, isGuestEmail } from '~/lib/demo/demo-mode';

const MAX_ENTRIES = 200;
const MAX_LINE = 2000;
const ICON: Record<string, string> = { info: '', warn: ' ⚠️', error: ' ❌' };
/** demo guests: at most this many lines per guest per window */
const GUEST_BUDGET = 400;
const GUEST_WINDOW_MS = 10 * 60 * 1000;
const guestSpent = new Map<string, { since: number; lines: number }>();

/** Lines this guest may still log now (and books them). */
function guestAllowance(userId: string, want: number): number {
  const now = Date.now();
  let b = guestSpent.get(userId);
  if (!b || now - b.since > GUEST_WINDOW_MS) {
    b = { since: now, lines: 0 };
    guestSpent.set(userId, b);
    // forget windows that are over, so the map stays as small as the live guest count
    if (guestSpent.size > 500) for (const [k, v] of guestSpent) if (now - v.since > GUEST_WINDOW_MS) guestSpent.delete(k);
  }
  const n = Math.max(0, Math.min(want, GUEST_BUDGET - b.lines));
  b.lines += n;
  return n;
}

interface Entry {
  seq?: unknown;
  t?: unknown;
  sid?: unknown;
  ev?: unknown;
  level?: unknown;
  data?: unknown;
}

export async function POST({ request }: { request: Request }) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return new Response('Unauthorized', { status: 401 });
  const guest = session.user.role !== 'admin' && isDemoMode() && isGuestEmail(session.user.email);
  if (session.user.role !== 'admin' && !guest) return new Response('Forbidden', { status: 403 });
  let body: { entries?: Entry[]; ua?: unknown };
  try {
    body = await request.json();
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }
  let entries = Array.isArray(body.entries) ? body.entries.slice(0, MAX_ENTRIES) : [];
  // 204 either way: the client must not keep retrying lines it will never get in
  if (guest) entries = entries.slice(0, guestAllowance(session.user.id, entries.length));
  const who = guest ? ` ${String(session.user.name ?? 'guest').replace(/[^\w ]/g, '').slice(0, 20)}` : '';
  for (const e of entries) {
    const t = typeof e.t === 'number' ? new Date(e.t).toISOString().slice(11, 23) : '?';
    const sid = String(e.sid ?? '?').slice(0, 12);
    const level = typeof e.level === 'string' ? e.level : 'info';
    const data = e.data && typeof e.data === 'object' ? ' ' + JSON.stringify(e.data) : '';
    const line = `🎛️ [LAB ${sid}${who}] ${t}${ICON[level] ?? ''} #${Number(e.seq) || 0} ${String(e.ev ?? '').slice(0, 80)}${data}`;
    // one event per line: a client can't start a fake one
    console.log(line.replace(/[\r\n]+/g, ' ').slice(0, MAX_LINE));
  }
  return new Response(null, { status: 204 });
}

export const Route = createFileRoute('/api/dj/lab-log')({
  server: {
    handlers: { POST },
  },
});
