import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ClipboardCheck, Copy, ListPlus, Loader2, Play, Repeat, StepForward, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { continuation, deleteSet, loadSets, setTime, setWhen as when, tracklistText, type Continuation, type SavedSet } from '@/lib/dj-lab/sets';
import { useHydrated } from './useLab';
import { SetReview } from './SetReview';

async function saveAsPlaylist(set: SavedSet) {
  const ids = [...new Set(set.tracks.map((t) => t.id))];
  const res = await fetch('/api/playlists/create-from-ids', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Lab set · ${when(set.startedAt)}`, songIds: ids }),
  });
  if (!res.ok) throw new Error(`${res.status}`);
}

/** A set from the server (/storage/sets): the whole thing, recipes and cues included, for a replay. */
async function fetchFullSet(id: string): Promise<SavedSet> {
  const res = await fetch(`/api/dj/lab-sets?id=${encodeURIComponent(id)}`, { credentials: 'include' });
  if (!res.ok) throw new Error(`${res.status}`);
  return (await res.json()).data as SavedSet;
}

const SHOWN = 20;

/**
 * Every Lab set, newest first: the ones played in this browser plus the older ones kept on the server
 * (this browser only keeps its newest 20). Tracklist, replay (from the start, from any song, or on from where
 * its last replay stopped, #569), copy, save as a playlist.
 */
export function RecentSets({
  onReplay,
  replaying,
}: {
  onReplay?: (set: SavedSet, from?: number, fromBar?: number) => void;
  replaying?: string | null;
}) {
  const [local, setLocal] = useState<SavedSet[]>(() => loadSets());
  const [showAll, setShowAll] = useState(false);
  const [fetching, setFetching] = useState<string | null>(null);
  // admin-only endpoint: anyone else just sees their local sets
  const { data: server = [] } = useQuery({
    queryKey: ['lab-sets', 'all'],
    queryFn: async () => {
      const res = await fetch('/api/dj/lab-sets?limit=200', { credentials: 'include' });
      if (!res.ok) return [] as SavedSet[];
      return ((await res.json()).data ?? []) as SavedSet[];
    },
    staleTime: 5 * 60 * 1000,
  });
  const localIds = useMemo(() => new Set(local.map((s) => s.id)), [local]);
  const sets = useMemo(() => {
    const merged = [...local, ...server.filter((s) => !localIds.has(s.id))];
    return merged.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
  }, [local, server, localIds]);
  const replay = async (set: SavedSet, from = 0, fromBar?: number) => {
    if (!onReplay) return;
    if (localIds.has(set.id)) return onReplay(set, from, fromBar);
    setFetching(set.id);
    try {
      onReplay(await fetchFullSet(set.id), from, fromBar);
    } catch (e) {
      toast.error(`Couldn't load that set (${(e as Error).message})`);
    } finally {
      setFetching(null);
    }
  };
  // where each shown set's last replay stopped, when it stopped before the end
  const continues = useMemo(() => {
    const out = new Map<string, Continuation>();
    for (const s of showAll ? sets : sets.slice(0, SHOWN)) {
      const c = continuation(s, sets);
      if (c) out.set(s.id, c);
    }
    return out;
  }, [sets, showAll]);
  // folded: tap a set to see its tracklist
  const [open, setOpen] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<SavedSet | null>(null);
  // the server render has no sets (localStorage): show them once hydrated, so the two match
  const hydrated = useHydrated();
  if (!hydrated || !sets.length) return null;
  const visible = showAll ? sets : sets.slice(0, SHOWN);
  return (
    <section className="space-y-2 pt-4">
      <h3 className="text-sm font-semibold">Your sets</h3>
      <ul className="divide-y rounded-lg border">
        {visible.map((set) => {
          const isOpen = open === set.id;
          const last = set.tracks[set.tracks.length - 1];
          const cont = continues.get(set.id);
          const contTrack = cont ? set.tracks[cont.from] : undefined;
          const busy = !!replaying || !!fetching;
          return (
            <li key={set.id} className="p-2.5">
              <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(isOpen ? null : set.id)} aria-expanded={isOpen}>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{when(set.startedAt)}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {set.tracks.length} tracks · {setTime(last?.at ?? 0)}+ · {set.setBpm} BPM · {set.mode === 'dropchain' ? 'drop-chain' : 'classic'}
                    {!localIds.has(set.id) && ' · saved on the server'}
                  </div>
                  {cont && (
                    <div className="truncate text-xs text-primary">
                      Replay stopped at #{cont.from + 1} of {set.tracks.length}
                    </div>
                  )}
                </div>
                <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-180')} />
              </button>
              {isOpen && (
                <div className="mt-2 space-y-2">
                  <ol className="space-y-1 text-sm">
                    {set.tracks.map((t, i) => (
                      <li key={`${t.id}-${i}`} className="flex items-center gap-2">
                        {onReplay && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void replay(set, i)}
                            className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                            aria-label={`Start the set here: ${t.title}`}
                            title="Start here: replay the set from this song"
                          >
                            <Play className="size-3" />
                          </button>
                        )}
                        <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">{setTime(t.at)}</span>
                        <span className="min-w-0 flex-1 truncate">
                          {t.title} <span className="text-muted-foreground">· {t.artist}</span>
                        </span>
                        {t.kind && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t.kind}
                            {t.choice ? ` · ${t.choice}` : ''}
                          </span>
                        )}
                      </li>
                    ))}
                  </ol>
                  <div className="flex flex-wrap gap-1.5">
                    {onReplay && cont && contTrack && (
                      <Button
                        size="sm"
                        className="max-w-full gap-1.5"
                        disabled={busy}
                        onClick={() => void replay(set, cont.from, cont.fromBar)}
                        title="Pick the set up where its last replay stopped, mixed the same way"
                      >
                        {replaying === set.id || fetching === set.id ? <Loader2 className="size-3.5 animate-spin" /> : <StepForward className="size-3.5" />}
                        <span className="truncate">
                          Continue from #{cont.from + 1} · {contTrack.title}
                        </span>
                      </Button>
                    )}
                    {onReplay && (
                      <Button size="sm" variant={cont ? 'outline' : 'default'} className="gap-1.5" disabled={busy} onClick={() => void replay(set)} title="Play this set again in the same order, mixed the same way">
                        {replaying === set.id || fetching === set.id ? <Loader2 className="size-3.5 animate-spin" /> : <Repeat className="size-3.5" />} Replay
                      </Button>
                    )}
                    <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setReviewing(set)} title="Mark each transition proven or needs work">
                      <ClipboardCheck className="size-3.5" /> Review transitions
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1.5"
                      onClick={() =>
                        navigator.clipboard
                          .writeText(tracklistText(set))
                          .then(() => toast.success('Tracklist copied'))
                          .catch(() => toast.error("Couldn't copy"))
                      }
                    >
                      <Copy className="size-3.5" /> Copy tracklist
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="gap-1.5"
                      onClick={() =>
                        saveAsPlaylist(set)
                          .then(() => toast.success('Saved as a playlist'))
                          .catch((e: Error) => toast.error(`Couldn't save: ${e.message}`))
                      }
                    >
                      <ListPlus className="size-3.5" /> Save as playlist
                    </Button>
                    {localIds.has(set.id) && (
                      <Button size="sm" variant="ghost" className="gap-1.5 text-muted-foreground" onClick={() => setLocal(deleteSet(set.id))}>
                        <Trash2 className="size-3.5" /> Delete
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {sets.length > SHOWN && (
        <Button variant="ghost" size="sm" className="w-full" onClick={() => setShowAll((v) => !v)}>
          {showAll ? 'Show fewer' : `Older sets (${sets.length - SHOWN} more)`}
        </Button>
      )}
      <SetReview set={reviewing} onClose={() => setReviewing(null)} />
    </section>
  );
}
