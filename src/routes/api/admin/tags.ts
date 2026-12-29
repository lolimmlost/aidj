/**
 * Fix tags (Admin page). Admins only, as the files are everybody's. Changes nothing.
 *
 * GET  ?q=                           songs by words, or the newest that need a look: { data: { songs, picard } }, `picard`: songs can be saved right away
 * GET  ?title=&artist=&duration=     what the song could be: { data: { matches, silent } }
 * POST { root, picks }               the choices as a session file for MusicBrainz Picard
 */
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { auth } from '~/lib/auth/auth';
import { picardIsSetUp } from '~/lib/services/picard';
import { findMatches, sessionFor, songsToFix } from '~/lib/services/tag-fix';

const no = (status: number, message: string) => Response.json({ message }, { status });

async function refuse(request: Request): Promise<Response | null> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return no(401, 'Sign in first.');
  return session.user.role === 'admin' ? null : no(403, 'Only an admin can fix tags.');
}

const text = z.string().trim().max(500);
const Body = z.object({
  root: text.min(1),
  picks: z.array(z.object({
    songId: text.min(1), title: text.min(1), artist: text.min(1),
    albumArtist: text.optional(), album: text.optional(), date: text.optional(), genre: text.optional(), isrc: text.optional(), recordingId: z.uuid().optional(), releaseId: z.uuid().optional(),
  })).min(1).max(100),
});

async function GET({ request }: { request: Request }) {
  const refused = await refuse(request);
  if (refused) return refused;
  const p = new URL(request.url).searchParams;
  const title = p.get('title')?.trim();
  try {
    if (title) return Response.json({ data: await findMatches({ title, artist: p.get('artist')?.trim() ?? '', duration: Number(p.get('duration')) || 0 }) });
    return Response.json({ data: { songs: await songsToFix(p.get('q') ?? ''), picard: picardIsSetUp() } });
  } catch {
    return no(502, "The music library didn't answer. Try again.");
  }
}

async function POST({ request }: { request: Request }) {
  const refused = await refuse(request);
  if (refused) return refused;
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return no(415, 'Send JSON.');
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return no(400, 'Pick 1 to 100 songs, and say where Picard finds your music.');
  try {
    const { file, gone } = await sessionFor(body.data.root, body.data.picks);
    if (gone === body.data.picks.length) return no(404, 'The library no longer has these songs. Search again.');
    return new Response(new Uint8Array(file), { headers: { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store', 'X-Songs-Gone': String(gone) } });
  } catch {
    return no(502, "The music library didn't answer. Try again.");
  }
}

export const Route = createFileRoute('/api/admin/tags')({ server: { handlers: { GET, POST } } });
export { GET, POST };
