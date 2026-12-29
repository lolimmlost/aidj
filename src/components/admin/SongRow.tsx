/** One song that can be saved or deleted right away: a new download (`path`) or a song in the library (`songId`). */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { LibrarySong } from '@/lib/services/tag-fix';
import { ask, Matches, pickOf, type Choice } from './FixTags';

export const post = async <T,>(body: unknown): Promise<T> => (await (await ask('downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()).data;

type Done = { kind: 'saved'; id: string; path: string; artist: string; title: string; lidarr?: string } | { kind: 'deleted'; id: string; lidarr?: string };

export function SongRow({ which, heading, detail, song }: {
  which: { songId: string } | { path: string; title: string };
  heading: string; detail: string;
  song: Pick<LibrarySong, 'search' | 'duration'> & { album: string; genre: string; year?: string };
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [sure, setSure] = useState(false);
  const [move, setMove] = useState(false);
  const [lidarr, setLidarr] = useState(true);
  const [done, setDone] = useState<Done | null>(null);
  const inLibrary = 'songId' in which;

  const act = useMutation({
    mutationFn: async (what: Choice | 'delete' | 'undo'): Promise<Done | null> => {
      if (what === 'undo') {
        await post(done!.kind === 'saved' ? { do: 'undo', id: done!.id, path: done!.path, artist: done!.artist, title: done!.title } : { do: 'restore', id: done!.id });
        return null;
      }
      if (what === 'delete') return { kind: 'deleted', ...(await post<{ id: string; lidarr: string }>({ do: 'delete', ...which, ...(inLibrary && { lidarr }) })) };
      const { songId: _none, ...pick } = pickOf('', what);
      const saved = await post<{ id: string; path: string; lidarr?: string }>(inLibrary ? { do: 'change', ...which, pick, move, lidarr } : { do: 'save', ...which, pick });
      return { kind: 'saved', ...saved, artist: what.artist, title: what.title };
    },
    onSuccess: (now) => { setDone(now); setOpen(false); setSure(false); return client.invalidateQueries({ queryKey: ['deleted-songs'] }); },
  });
  const problem = act.error && <p role="alert" className="px-4 sm:px-6 pb-3 text-sm text-destructive">{act.error.message}</p>;

  if (done) {
    return (
      <li className="border-b border-border/50">
        <div className="flex items-center gap-3 px-4 sm:px-6 py-3 text-sm">
          <span role="status" className="flex-1 min-w-0">
            <span className="block truncate">{done.kind === 'saved' ? `${done.artist} – ${done.title}` : heading}</span>
            <span className="block break-words text-xs text-primary">{done.kind === 'saved' ? `Saved: ${done.path}` : 'Deleted. You can put it back for 30 days.'}</span>
            {done.lidarr && <span className="block text-xs text-muted-foreground">{done.lidarr}</span>}
          </span>
          <Button variant="ghost" size="sm" disabled={act.isPending} aria-label={`Undo ${heading}`} onClick={() => act.mutate('undo')}>Undo</Button>
        </div>
        {problem}
      </li>
    );
  }
  return (
    <li className="border-b border-border/50">
      <button type="button" className="w-full text-left px-4 sm:px-6 py-3 text-sm" aria-expanded={open} onClick={() => { setOpen(!open); setSure(false); }}>
        <span className="block truncate">{heading}</span>
        <span className="block truncate text-xs text-muted-foreground">{detail}</span>
      </button>
      {act.isPending && <p role="status" className="px-4 sm:px-6 pb-3 text-sm text-muted-foreground">Working…</p>}
      {problem}
      {open && (
        <>
          {inLibrary && (
            <div className="px-4 sm:px-6 pb-3 space-y-2 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={move} onChange={(e) => setMove(e.target.checked)} /> Move to the right folder (best when the artist was wrong)</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={lidarr} onChange={(e) => setLidarr(e.target.checked)} /> Tell Lidarr when the artist was wrong or I delete it</label>
            </div>
          )}
          <Matches song={song} now={{ album: song.album, genre: song.genre, year: song.year ?? '' }} busy={act.isPending} onPick={(choice) => act.mutate(choice)} />
          <div className="flex flex-wrap items-center gap-2 px-4 sm:px-6 pb-4 text-sm">
            {sure ? (
              <>
                <span>Delete this song?{inLibrary && " It leaves everybody's likes and playlists, and an Undo doesn't bring those back."}</span>
                <Button size="sm" variant="destructive" disabled={act.isPending} onClick={() => act.mutate('delete')}>Yes, delete it</Button>
                <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => setSure(false)}>Keep it</Button>
              </>
            ) : <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => setSure(true)}>Delete</Button>}
          </div>
        </>
      )}
    </li>
  );
}
