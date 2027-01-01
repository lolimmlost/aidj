/**
 * The now-playing picture for OBS. The Lab tells what plays (POST, admin only, like the Lab); OBS opens
 * GET ?key=… without signing in. GET without a key: your key; POST ?new=1: another one, which ends the old address.
 */
import { createFileRoute } from '@tanstack/react-router';
import { auth } from '~/lib/auth/auth';
import { OVERLAY_PAGE, overlayFor, overlayKey, setOverlay } from '~/lib/services/stream-overlay';

const fresh = { 'Cache-Control': 'no-store' };

async function admin(request: Request): Promise<string | Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return new Response('Unauthorized', { status: 401 });
  if (session.user.role !== 'admin') return new Response('Forbidden', { status: 403 });
  return session.user.id;
}

export async function GET({ request }: { request: Request }) {
  const params = new URL(request.url).searchParams;
  const key = params.get('key');
  if (key === null) {
    const user = await admin(request);
    return typeof user === 'string' ? Response.json({ data: { key: await overlayKey(user) } }, { headers: fresh }) : user;
  }
  const state = await overlayFor(key);
  if (state === undefined) return new Response('Not found', { status: 404, headers: fresh });
  if (params.has('data')) return Response.json({ data: state }, { headers: fresh });
  return new Response(OVERLAY_PAGE, { headers: { ...fresh, 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer' } });
}

export async function POST({ request }: { request: Request }) {
  const user = await admin(request);
  if (typeof user !== 'string') return user;
  if (new URL(request.url).searchParams.has('new')) return Response.json({ data: { key: await overlayKey(user, true) } }, { headers: fresh });
  const body = await request.text();
  if (body.length > 4096) return new Response('Too big', { status: 413 });
  try {
    setOverlay(user, JSON.parse(body));
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }
  return new Response(null, { status: 204 });
}

export const Route = createFileRoute('/api/dj/stream-overlay')({
  server: {
    handlers: { GET, POST },
  },
});
