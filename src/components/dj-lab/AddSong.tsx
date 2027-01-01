import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ListPlus, Loader2, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { searchLibrary } from '@/lib/dj-lab/crate';
import type { EngineSnapshot, LabEngine } from '@/lib/dj-lab/engine';

/** Any song of the library for the playing set, in the crate or not: queue it or lock it, like a pick. */
export function AddSong({ engine, snap }: { engine: LabEngine; snap: EngineSnapshot }) {
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setQuery(text.trim()), 300);
    return () => clearTimeout(id);
  }, [text]);
  const wanted = query.length > 1;
  const found = useQuery({
    queryKey: ['dj-lab', 'search', query],
    queryFn: () => searchLibrary(query),
    enabled: wanted,
    staleTime: 60_000,
  });
  const next = snap.next;
  const frozen = next?.state === 'committed' || next?.state === 'mixing' || next?.state === 'loading';
  const played = new Set(snap.history.map((h) => h.song.id));
  const queued = new Set(snap.queue.map((q) => q.id));

  return (
    <section className="space-y-1.5">
      <Input
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Add any song, also from outside the crate"
        aria-label="Search all songs"
        className="h-8"
      />
      {wanted && found.isLoading && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" /> Searching…
        </p>
      )}
      {wanted && found.isError && <p className="text-xs text-destructive">The search failed: {found.error.message}</p>}
      {wanted && found.data?.length === 0 && <p className="text-xs text-muted-foreground">Nothing matches “{query}”.</p>}
      {wanted && !!found.data?.length && (
        <Card className="overflow-hidden">
          <ul className="max-h-80 divide-y overflow-y-auto">
            {found.data.map((song) => {
              const where =
                song.id === snap.now?.song.id
                  ? 'playing'
                  : song.id === next?.song.id && next.state !== 'failed'
                    ? 'next'
                    : queued.has(song.id)
                      ? 'queued'
                      : played.has(song.id)
                        ? 'played'
                        : undefined;
              return (
                <li key={song.id} className="flex items-center gap-2 px-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{song.title}</div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {song.artist}
                      {song.bpm ? ` · ${song.bpm} BPM` : ''}
                      {where ? ` · ${where}` : ''}
                    </div>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    // the queue passes over a song this set has played: lock that one by hand
                    disabled={!!where}
                    onClick={() => engine.enqueue([song])}
                    className="size-7 shrink-0"
                    aria-label={`Queue ${song.title}`}
                    title="Queue: plays after the locked song and anything queued"
                  >
                    <ListPlus className="size-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={frozen || where === 'playing' || where === 'next'}
                    onClick={() => void engine.lock(song)}
                    className="h-7 shrink-0 gap-1 px-2 text-xs"
                    aria-label={`Lock ${song.title}`}
                    title="Play it next, in place of the locked song"
                  >
                    <Lock className="size-3" /> Lock
                  </Button>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </section>
  );
}
