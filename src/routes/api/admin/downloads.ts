/**
 * New MeTube downloads (Admin > Fix tags), tagged and moved into the music folder by Picard. Admins only.
 *
 * GET                                { data: { on, songs } }: `on` is false when Picard isn't set up
 * POST { path, title, pick }         tags and moves one: { data: { id, path } }
 * POST { undo, path, artist, title } puts it back as it was: { data: { path } }
 */
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { auth } from '~/lib/auth/auth';
import { newDownloads, PicardError, picardIsSetUp, saveDownload, undoDownload } from '~/lib/services/picard';

const no = (status: number, message: string) => Response.json({ message }, { status });

async function asAdmin(request: Request, work: () => Promise<Response>): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return no(401, 'Sign in first.');
  if (session.user.role !== 'admin') return no(403, 'Only an admin can fix tags.');
  try {
    return await work();
  } catch (e) {
    if (e instanceof PicardError) return no(e.status, e.message);
    console.error('[picard]', e);
    return no(500, 'Something went wrong. Try again.');
  }
}

const text = z.string().trim().max(500), path = z.string().min(1).max(4000);
const Save = z.object({
  path, title: text,
  pick: z.object({
    title: text.min(1), artist: text.min(1),
    albumArtist: text.optional(), album: text.optional(), date: text.optional(), genre: text.optional(), isrc: text.optional(), recordingId: z.uuid().optional(), releaseId: z.uuid().optional(),
  }),
});
const Undo = z.object({ undo: z.string().regex(/^[0-9a-f]{32}$/), path, artist: text, title: text });

const GET = ({ request }: { request: Request }) => asAdmin(request, async () => {
  const on = picardIsSetUp();
  return Response.json({ data: { on, songs: on ? await newDownloads() : [] } });
});

const POST = ({ request }: { request: Request }) => asAdmin(request, async () => {
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return no(415, 'Send JSON.');
  const body = await request.json().catch(() => null);
  const undo = Undo.safeParse(body);
  if (undo.success) return Response.json({ data: await undoDownload(undo.data.undo, undo.data) });
  const save = Save.safeParse(body);
  if (!save.success) return no(400, 'A song needs a title and an artist.');
  return Response.json({ data: await saveDownload(save.data.path, save.data.title, save.data.pick) });
});

export const Route = createFileRoute('/api/admin/downloads')({ server: { handlers: { GET, POST } } });
export { GET, POST };
