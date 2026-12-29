/**
 * Songs changed by Picard (Admin > Fix tags): new MeTube downloads, and the library. Admins only.
 *
 * GET                                          { data: { on, songs } }: new downloads. `on` is false when Picard isn't set up
 * GET  ?deleted=1                              { data: { songs } }: what can be put back
 * POST { do: 'save', path, title, pick }       tags a download and moves it into the music folder: { data: { id, path } }
 * POST { do: 'change', songId, pick, move, lidarr }  the same for a song in the library: { data: { id, path, lidarr } }
 * POST { do: 'delete', songId | path + title, lidarr }  { data: { id, lidarr } }
 * POST { do: 'undo', id, path, artist, title } puts a changed song back as it was: { data: { path } }
 * POST { do: 'restore', id }                   puts a deleted song back: { data: { path } }
 */
import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { auth } from '~/lib/auth/auth';
import { changeSong, deletedSongs, deleteSong, newDownloads, PicardError, picardIsSetUp, putBack, saveDownload, undoDownload } from '~/lib/services/picard';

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
const songId = z.string().min(1).max(100), id = z.string().regex(/^[0-9a-f]{32}$/), lidarr = z.boolean().default(false);
const pick = z.object({
  title: text.min(1), artist: text.min(1),
  albumArtist: text.optional(), album: text.optional(), date: text.optional(), genre: text.optional(), isrc: text.optional(), recordingId: z.uuid().optional(), releaseId: z.uuid().optional(),
});
const Body = z.union([
  z.object({ do: z.literal('save'), path, title: text, pick }),
  z.object({ do: z.literal('change'), songId, pick, move: z.boolean().default(false), lidarr }),
  z.object({ do: z.literal('delete'), songId, lidarr }),
  z.object({ do: z.literal('delete'), path, title: text }),
  z.object({ do: z.literal('undo'), id, path, artist: text, title: text }),
  z.object({ do: z.literal('restore'), id }),
]);

const GET = ({ request }: { request: Request }) => asAdmin(request, async () => {
  const on = picardIsSetUp();
  if (new URL(request.url).searchParams.has('deleted')) return Response.json({ data: { songs: on ? await deletedSongs() : [] } });
  return Response.json({ data: { on, songs: on ? await newDownloads() : [] } });
});

const POST = ({ request }: { request: Request }) => asAdmin(request, async () => {
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return no(415, 'Send JSON.');
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return no(400, 'A song needs a title and an artist.');
  const b = parsed.data;
  const work = () => {
    switch (b.do) {
      case 'save': return saveDownload(b.path, b.title, b.pick);
      case 'change': return changeSong(b.songId, b.pick, b);
      case 'delete': return deleteSong(b, 'lidarr' in b && b.lidarr);
      case 'undo': return undoDownload(b.id, b);
      case 'restore': return putBack(b.id);
    }
  };
  return Response.json({ data: await work() });
});

export const Route = createFileRoute('/api/admin/downloads')({ server: { handlers: { GET, POST } } });
export { GET, POST };
