/** Admin > Fix tags: what MeTube downloaded. Say what a song is, and Picard tags it and moves it into the music folder. */
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { Download } from '@/lib/services/picard';
import { ask, length, line, Matches, pickOf, type Choice } from './FixTags';

interface Saved { id: string; path: string; artist: string; title: string }

const post = async <T,>(body: unknown): Promise<T> => (await (await ask('downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()).data;

export function NewDownloads() {
  const [open, setOpen] = useState<string | null>(null);
  const [saved, setSaved] = useState<Map<string, Saved>>(new Map());
  const list = useQuery({ queryKey: ['new-downloads'], queryFn: async (): Promise<{ on: boolean; songs: Download[] }> => (await (await ask('downloads')).json()).data, retry: false, refetchOnWindowFocus: false });

  const save = useMutation({
    mutationFn: async ({ song, choice }: { song: Download; choice: Choice }) => {
      const { songId: _none, ...pick } = pickOf('', choice);
      return { ...(await post<{ id: string; path: string }>({ path: song.path, title: song.title, pick })), artist: choice.artist, title: choice.title };
    },
    onSuccess: (now, { song }) => { setSaved((all) => new Map(all).set(song.path, now)); setOpen(null); },
  });
  const undo = useMutation({
    mutationFn: ({ now }: { from: string; now: Saved }) => post({ undo: now.id, path: now.path, artist: now.artist, title: now.title }),
    onSuccess: (_, { from }) => setSaved((all) => { const next = new Map(all); next.delete(from); return next; }),
  });
  const busy = save.isPending || undo.isPending;

  if (list.data && !list.data.on) return null;
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 px-4 sm:px-6 py-4 border-b border-border">
        <div className="flex-1 min-w-0">
          <h2 className="font-semibold text-sm">New from MeTube</h2>
          <p className="text-sm text-muted-foreground">Tap a song and save what it is. It moves into your music folder.</p>
        </div>
        <Button variant="outline" size="sm" disabled={list.isFetching || busy} onClick={() => { save.reset(); undo.reset(); setSaved(new Map()); list.refetch(); }}>Refresh</Button>
      </div>
      {list.isPending && <p role="status" className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">Loading…</p>}
      {list.error && <p role="alert" className="px-4 sm:px-6 py-4 text-sm text-destructive">{list.error.message}</p>}
      {list.data?.songs.length === 0 && <p className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">Nothing new.</p>}
      <ul className="max-h-[60vh] overflow-y-auto">
        {list.data?.songs.map((s) => {
          const now = saved.get(s.path);
          const problem = (save.variables?.song.path === s.path && save.error) || (undo.variables?.from === s.path && undo.error);
          return (
            <li key={s.path} className="border-b border-border/50">
              {now ? (
                <div className="flex items-center gap-3 px-4 sm:px-6 py-3 text-sm">
                  <span className="flex-1 min-w-0">
                    <span className="block truncate">{now.artist} – {now.title}</span>
                    <span role="status" className="block truncate text-xs text-primary">Saved: {now.path}</span>
                  </span>
                  <Button variant="ghost" size="sm" disabled={busy} aria-label={`Undo ${now.artist} – ${now.title}`} onClick={() => undo.mutate({ from: s.path, now })}>Undo</Button>
                </div>
              ) : (
                <button type="button" className="w-full text-left px-4 sm:px-6 py-3 text-sm" aria-expanded={open === s.path} onClick={() => setOpen(open === s.path ? null : s.path)}>
                  <span className="block truncate">{s.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{line(s.artist, s.genre, length(s.duration))}</span>
                </button>
              )}
              {problem && <p role="alert" className="px-4 sm:px-6 pb-3 text-sm text-destructive">{problem.message}</p>}
              {!now && open === s.path && (
                <>
                  {save.isPending && <p role="status" className="px-4 sm:px-6 pb-3 text-sm text-muted-foreground">Saving…</p>}
                  <Matches song={s} save busy={busy} onPick={(choice) => { undo.reset(); save.mutate({ song: s, choice }); }} />
                </>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
