import { createFileRoute } from "@tanstack/react-router";
import { getConfig } from '@/lib/config/config';
import { getAuthToken, token, clientId } from '@/lib/services/navidrome';
import { requireSession } from '@/lib/utils/api-response';

/**
 * Server-side cache for artist lists. The artist page's header asks for the whole library's
 * artists (`_end=10000`) to link similar artists, and Navidrome takes 1.7–3.3 s to answer. Every
 * request goes out with the shared admin token, so the answer is the same for every user and can
 * be shared. Fresh for 5 minutes; after that the stored copy is still served at once (up to 6 h)
 * while one background request refreshes it.
 */
const FRESH_MS = 5 * 60 * 1000;
const STALE_MS = 6 * 60 * 60 * 1000;
const MAX_ENTRIES = 50;

interface Entry { body: string; at: number }
const cache = new Map<string, Entry>();
const inFlight = new Map<string, Promise<{ status: number; body: string }>>();

async function fetchArtists(search: string): Promise<{ status: number; body: string }> {
  const config = getConfig();
  await getAuthToken();

  const url = new URL(`${config.navidromeUrl}/api/artist`);
  url.search = search;

  const headers = new Headers();
  if (token && clientId) {
    headers.set('x-nd-authorization', `Bearer ${token}`);
    headers.set('x-nd-client-unique-id', clientId);
  }

  const response = await fetch(url.toString(), { method: 'GET', headers });
  const body = JSON.stringify(await response.json());
  if (response.ok) {
    cache.delete(search); // re-insert so Map order tracks recency
    cache.set(search, { body, at: Date.now() });
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  }
  return { status: response.status, body };
}

/** One upstream request per query at a time; concurrent callers share it. */
function fetchShared(search: string) {
  let p = inFlight.get(search);
  if (!p) {
    p = fetchArtists(search).finally(() => inFlight.delete(search));
    inFlight.set(search, p);
  }
  return p;
}

function json(body: string, status: number, cacheState: string) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'X-AIDJ-Cache': cacheState,
    },
  });
}

export const Route = createFileRoute("/api/navidrome/api/artist")({
  server: {
    handlers: {
  GET: async ({ request }) => {
    try {
      const session = await requireSession(request);
      if (session instanceof Response) return session;

      const config = getConfig();
      if (!config.navidromeUrl) {
        return new Response(JSON.stringify({ error: 'Navidrome not configured' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const search = new URL(request.url).search;
      const hit = cache.get(search);
      const age = hit ? Date.now() - hit.at : Infinity;
      if (hit && age < FRESH_MS) return json(hit.body, 200, 'hit');
      if (hit && age < STALE_MS) {
        void fetchShared(search).catch((err) => console.warn('Navidrome artist refresh failed:', err));
        return json(hit.body, 200, 'stale');
      }

      const { status, body } = await fetchShared(search);
      return json(body, status, 'miss');
    } catch (error: unknown) {
      console.error('Navidrome artist proxy failed:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      return new Response(JSON.stringify({ error: message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  },
    },
  },
});
