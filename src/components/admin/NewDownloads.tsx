/** Admin > Fix tags: what MeTube downloaded, and what was deleted. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { Deleted, Download } from '@/lib/services/picard';
import { normalizeGenre } from '@/lib/services/genre-hierarchy';
import { ask, length, line } from './FixTags';
import { post, SongRow } from './SongRow';

export function NewDownloads() {
  const [round, setRound] = useState(0); // a new list forgets what was done to the last one
  const list = useQuery({ queryKey: ['new-downloads'], queryFn: async (): Promise<{ on: boolean; songs: Download[] }> => (await (await ask('downloads')).json()).data, retry: false, refetchOnWindowFocus: false });
  if (list.data && !list.data.on) return null;
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 px-4 sm:px-6 py-4 border-b border-border">
        <div className="flex-1 min-w-0">
          <h2 className="font-semibold text-sm">New from MeTube</h2>
          <p className="text-sm text-muted-foreground">Tap a song and save what it is. It moves into your music folder.</p>
        </div>
        <Button variant="outline" size="sm" disabled={list.isFetching} onClick={() => list.refetch().then(() => setRound((n) => n + 1))}>Refresh</Button>
      </div>
      {list.isPending && <p role="status" className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">Loading…</p>}
      {list.error && <p role="alert" className="px-4 sm:px-6 py-4 text-sm text-destructive">{list.error.message}</p>}
      {list.data?.songs.length === 0 && <p className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">Nothing new.</p>}
      <ul className="max-h-[60vh] overflow-y-auto">
        {list.data?.songs.map((s) => (
          <SongRow key={`${round} ${s.path}`} which={{ path: s.path, title: s.title }} heading={s.title} detail={line(s.artist, s.genre, length(s.duration))} song={{ ...s, genre: normalizeGenre(s.genre) && s.genre }} />
        ))}
      </ul>
    </Card>
  );
}

export function DeletedSongs() {
  const client = useQueryClient();
  const list = useQuery({ queryKey: ['deleted-songs'], queryFn: async (): Promise<Deleted[]> => (await (await ask('downloads?deleted=1')).json()).data.songs, retry: false });
  const back = useMutation({ mutationFn: (id: string) => post({ do: 'restore', id }), onSuccess: () => client.invalidateQueries({ queryKey: ['deleted-songs'] }) });
  if (!list.data?.length) return null;
  return (
    <Card className="overflow-hidden">
      <h2 className="px-4 sm:px-6 py-4 border-b border-border font-semibold text-sm">Deleted, kept for 30 days</h2>
      {back.error && <p role="alert" className="px-4 sm:px-6 py-3 text-sm text-destructive">{back.error.message}</p>}
      <ul className="max-h-[40vh] overflow-y-auto">
        {list.data.map((s) => (
          <li key={s.id} className="flex items-center gap-3 px-4 sm:px-6 py-3 border-b border-border/50 text-sm">
            <span className="flex-1 min-w-0 break-words">{s.path}</span>
            <Button variant="ghost" size="sm" disabled={back.isPending} aria-label={`Put back ${s.path}`} onClick={() => back.mutate(s.id)}>Put back</Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
