/**
 * POST /api/demo/guest — one tap into the public demo: creates a throwaway guest account and
 * signs it in (demo mode only; 404 otherwise). The iPhone app gets the session as a token, like from any
 * other sign-in (app-session.ts).
 */
import { createFileRoute } from '@tanstack/react-router';
import { parseSetCookieHeader } from 'better-auth/cookies';
import { mayGetToken } from '~/lib/auth/app-session';
import { auth } from '~/lib/auth/auth';
import { isDemoMode, isGuestEmail } from '~/lib/demo/demo-mode';

// Phone carriers put many people behind one IP, so this is generous; the daily cap
// (DEMO_MAX_GUESTS_PER_DAY) is the real backstop.
const PER_IP_PER_HOUR = Number(process.env.DEMO_GUESTS_PER_IP_PER_HOUR || 30);
const recent = new Map<string, number[]>();
let lastPrune = 0;

function rateLimited(ip: string): boolean {
  const now = Date.now();
  // drop IPs idle for an hour, so a traffic spike doesn't grow the map forever
  if (now - lastPrune > 10 * 60 * 1000) {
    lastPrune = now;
    for (const [k, v] of recent) if (!v.length || now - v[v.length - 1] > 60 * 60 * 1000) recent.delete(k);
  }
  const hits = (recent.get(ip) ?? []).filter((t) => now - t < 60 * 60 * 1000);
  if (hits.length >= PER_IP_PER_HOUR) {
    recent.set(ip, hits);
    return true;
  }
  hits.push(now);
  recent.set(ip, hits);
  if (recent.size > 5000) recent.clear(); // bounded memory; worst case a burst slips through once
  return false;
}

const json = (body: unknown, status: number, extra?: Headers) => {
  const headers = new Headers(extra);
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(body), { status, headers });
};

export const Route = createFileRoute('/api/demo/guest')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!isDemoMode()) return new Response('Not found', { status: 404 });
        if (request.headers.get('sec-fetch-site') === 'cross-site') {
          return json({ error: 'Cross-site request refused' }, 403);
        }
        // Already signed in as a guest (e.g. came back to the sign-in page): keep that session
        // instead of making a second account.
        const existing = await auth.api.getSession({ headers: request.headers }).catch(() => null);
        if (existing && isGuestEmail(existing.user.email)) return json({ ok: true, reused: true }, 200);

        const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
        if (rateLimited(ip)) return json({ code: 'DEMO_LIMIT', error: 'Too many demo sessions from your network. Try again in an hour.' }, 429);

        try {
          const { guestCapReached, newGuestIdentity } = await import('~/lib/demo/guest-accounts');
          if (await guestCapReached()) return json({ code: 'DEMO_FULL', error: 'The demo is full for today. Please come back tomorrow.' }, 503);
          const res = await auth.api.signUpEmail({ body: newGuestIdentity(), headers: request.headers, asResponse: true });
          if (!res.ok) {
            console.error(`[Demo] Guest sign-up failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
            return json({ error: 'Could not start a demo session' }, 500);
          }
          const body = (await res.clone().json()) as { user?: { id?: string; name?: string; email?: string } };
          // their starting library; never blocks the sign-in
          try {
            const { seedGuestLibrary } = await import('~/lib/demo/guest-accounts');
            if (body.user?.id) await seedGuestLibrary(body.user.id, body.user.name, body.user.email);
          } catch (err) {
            console.warn('[Demo] Could not seed the guest library:', err);
          }
          const cookies = new Headers();
          for (const c of res.headers.getSetCookie()) cookies.append('Set-Cookie', c);
          if (!mayGetToken(request.headers)) return json({ ok: true }, 200, cookies);
          // The bearer plugin only answers requests that came in through /api/auth.
          const { name } = (await auth.$context).authCookies.sessionToken;
          const token = res.headers.getSetCookie().map((c) => parseSetCookieHeader(c).get(name)?.value).find(Boolean);
          if (!token) return json({ error: 'Could not start a demo session' }, 500);
          return json({ ok: true, user: body.user }, 200, new Headers({ 'Set-Auth-Token': token }));
        } catch (err) {
          console.error('[Demo] Guest sign-up failed:', err);
          return json({ error: 'Could not start a demo session' }, 500);
        }
      },
    },
  },
});
