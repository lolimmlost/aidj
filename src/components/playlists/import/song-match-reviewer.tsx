import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Check, ChevronLeft, ChevronRight, Loader2, Music } from 'lucide-react';

interface SongMatch {
  platform: string;
  platformId: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  confidence: 'exact' | 'high' | 'low' | 'none';
  matchScore: number;
  matchReason: string;
}

interface SongMatchResult {
  originalSong: { title: string; artist: string; album?: string; duration?: number };
  matches: SongMatch[];
  selectedMatch?: { platform: string; platformId: string };
  status: 'matched' | 'pending_review' | 'no_match' | 'skipped';
}
type OriginalSong = SongMatchResult['originalSong'];

/** Where the review stands once your picks are saved. */
export interface ReviewState {
  /** songs that went into the playlist with this save */
  added: number;
  /** all songs so far that you said aren't in your library: they can be downloaded */
  none: OriginalSong[];
  /** songs you haven't looked at yet */
  open: OriginalSong[];
}

interface SongMatchReviewerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  importJobId: string;
  matchResults: SongMatchResult[];
  onSaved: (state: ReviewState) => void;
}

/** How long a pick shows its tick before the next song comes. */
const NEXT_AFTER_MS = 300;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The songs an import wasn't sure about, one after the other: a tap on the right one (or on "None of these") is all it
 * takes, and the next song comes by itself. Closing it, however that happens, saves the picks so far; opened again, it
 * goes on with the songs that are left.
 */
export function SongMatchReviewer({ open, onOpenChange, importJobId, matchResults, onSaved }: SongMatchReviewerProps) {
  const pending = matchResults.filter((r) => r.status === 'pending_review');
  // By place in `pending`; null: none of these. What is saved doesn't come up again.
  const [saved, setSaved] = useState<Map<number, SongMatch | null>>(() => new Map());
  const [picks, setPicks] = useState<Map<number, SongMatch | null>>(() => new Map());
  const left = pending.map((_, i) => i).filter((i) => !saved.has(i));
  /** Which of `left` is on the screen; past the last one: all have an answer. */
  const [at, setAt] = useState(0);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const picked = [...picks.values()].filter((m) => m !== null).length;
  const current = left[at];
  const song = current === undefined ? undefined : pending[current];
  const choice = current === undefined ? undefined : picks.get(current);

  const save = useMutation({
    mutationFn: async () => {
      const chosen = [...picks].flatMap(([i, m]) => (m ? [{ originalSong: pending[i].originalSong, selectedMatch: { platform: m.platform, platformId: m.platformId }, status: 'matched' as const }] : []));
      if (!chosen.length) return 0;
      // Songs matched by themselves are in the playlist already: only your picks go there now.
      const response = await fetch('/api/playlists/import', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ importJobId, matchResults: chosen }) });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || error.error || `Server error (${response.status})`);
      }
      const data = await response.json().catch(() => null);
      return (data?.data?.songsAdded as number | undefined) ?? chosen.length;
    },
    onSuccess: (added) => {
      const all = new Map([...saved, ...picks]);
      setSaved(all);
      setPicks(new Map());
      setAt(0);
      const open = pending.filter((_, i) => !all.has(i)).map((r) => r.originalSong);
      const none = pending.filter((_, i) => all.get(i) === null).map((r) => r.originalSong);
      const rest = open.length ? `${plural(open.length, 'song')} still to review` : none.length ? `${plural(none.length, 'song')} not in your library: you can download ${none.length === 1 ? 'it' : 'them'} next` : undefined;
      if (added > 0) toast.success(`${plural(added, 'song')} added to the playlist`, { description: rest });
      else if (rest) toast.info('Review saved', { description: rest });
      onSaved({ added, none, open });
      onOpenChange(false);
    },
    onError: (error: Error) =>
      toast.error("Your picks aren't saved yet", { description: `${error.message.slice(0, 100)}. They are still here: open the review and save again.` }),
  });

  const pick = (match: SongMatch | null) => {
    if (current === undefined || save.isPending) return;
    const now = new Map(picks).set(current, match);
    setPicks(now);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      // the next one without an answer, also one passed over before
      const next = left.findIndex((i, n) => n > at && !now.has(i));
      const first = next >= 0 ? next : left.findIndex((i) => !now.has(i));
      setAt(first >= 0 ? first : left.length);
    }, NEXT_AFTER_MS);
  };
  const go = (to: number) => {
    window.clearTimeout(timerRef.current);
    setAt(Math.max(0, Math.min(left.length, to)));
  };

  if (!left.length) return null;

  const isDone = picks.size === left.length;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) return onOpenChange(true);
        // ×, a swipe, a tap beside it: the sheet goes, and what you picked is kept
        window.clearTimeout(timerRef.current);
        onOpenChange(false);
        if (picks.size && !save.isPending) save.mutate();
      }}
    >
      <DialogContent sheet className="w-[calc(100%-2rem)] sm:w-auto sm:max-w-[440px] max-h-[calc(100dvh-2rem)] flex flex-col p-4 gap-3">
        <DialogHeader className="space-y-0.5 pb-1">
          <DialogTitle>Review song matches</DialogTitle>
          <DialogDescription className="text-[13px]">Tap the one that is the same song. The next one comes by itself.</DialogDescription>
        </DialogHeader>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-[13px] text-muted-foreground">
            <button type="button" aria-label="Previous song" onClick={() => go(at - 1)} disabled={at === 0} className="-ml-2.5 grid size-11 place-items-center rounded-full disabled:opacity-30">
              <ChevronLeft className="size-5" aria-hidden />
            </button>
            <span aria-live="polite">{song ? `Song ${at + 1} of ${left.length}` : 'All reviewed'}</span>
            <button type="button" aria-label="Next song" onClick={() => go(at + 1)} disabled={!song || (at === left.length - 1 && !isDone)} className="-mr-2.5 grid size-11 place-items-center rounded-full disabled:opacity-30">
              <ChevronRight className="size-5" aria-hidden />
            </button>
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-primary transition-all duration-300" style={{ width: `${(picks.size / left.length) * 100}%` }} />
          </div>
        </div>

        {song ? (
          <>
            <div className="flex shrink-0 items-start gap-2 rounded-md bg-muted p-2">
              <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded bg-primary/10">
                <Music className="h-3.5 w-3.5 text-primary" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold">{song.originalSong.title}</p>
                <p className="truncate text-[13px] text-muted-foreground">{song.originalSong.artist}</p>
                {song.originalSong.album && <p className="truncate text-xs text-muted-foreground">Album: {song.originalSong.album}</p>}
              </div>
            </div>

            <div role="group" aria-label="Which of these is the same song?" className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain">
              {song.matches.map((match) => (
                <Option key={match.platformId} isChosen={choice?.platformId === match.platformId} onClick={() => pick(match)}>
                  <span className="block truncate text-[15px] font-medium">{match.title}</span>
                  <span className="block truncate text-[13px] text-muted-foreground">{match.artist}{match.album ? ` · ${match.album}` : ''}</span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Badge variant="outline" className="h-4 px-1 text-[11px]">{Math.round(match.matchScore)}%</Badge>
                    {match.duration ? `${Math.floor(match.duration / 60)}:${String(Math.round(match.duration % 60)).padStart(2, '0')}` : null}
                  </span>
                </Option>
              ))}
              <Option isChosen={choice === null} onClick={() => pick(null)}>
                <span className="block text-[15px] font-medium">None of these / not in my library</span>
                <span className="block text-xs text-muted-foreground">You can download it next.</span>
              </Option>
            </div>
          </>
        ) : (
          <p className="py-6 text-center text-[15px]">
            {picked ? `${plural(picked, 'song')} to add` : 'Nothing to add'}
            {picks.size > picked ? `, ${picks.size - picked} not in your library` : ''}.
          </p>
        )}

        <Button variant={isDone ? 'default' : 'outline'} disabled={save.isPending} onClick={() => save.mutate()} className="h-11 w-full shrink-0">
          {save.isPending ? (
            <>
              <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />
              Saving…
            </>
          ) : isDone ? (
            picked ? `Add ${plural(picked, 'song')} to the playlist` : 'Done'
          ) : picks.size ? (
            'Save and finish later'
          ) : (
            'Finish later'
          )}
        </Button>
      </DialogContent>
    </Dialog>
  );
}

function Option({ isChosen, onClick, children }: { isChosen: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={isChosen}
      onClick={onClick}
      className={`flex min-h-14 w-full items-center gap-2.5 rounded-xl border p-2.5 text-left transition-colors ${isChosen ? 'border-primary bg-primary/10' : 'hover:bg-muted/50'}`}
    >
      <span className={`grid size-5 shrink-0 place-items-center rounded-full border ${isChosen ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50'}`}>
        {isChosen && <Check className="size-3.5" aria-hidden />}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  );
}
