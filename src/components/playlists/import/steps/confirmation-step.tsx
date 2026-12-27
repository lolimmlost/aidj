import { useState } from 'react';
import { CheckCircle2, AlertTriangle, ListMusic, Download, Loader2, Eye } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { toast } from '@/lib/toast';

interface MatchReport {
  summary: {
    total: number;
    matched: number;
    noMatch: number;
    pendingReview: number;
  };
  byConfidence: Record<string, number>;
  unmatchedCount: number;
  pendingReviewCount: number;
}

interface UnmatchedSong {
  title: string;
  artist: string;
  album?: string;
}

interface ImportResult {
  importJobId: string;
  playlistName: string;
  createdPlaylistId: string | null;
  matchReport: MatchReport;
  parseWarnings: string[];
  unmatchedSongs?: UnmatchedSong[];
}

interface ConfirmationStepProps {
  importResult: ImportResult;
  playlistName: string;
  onReviewClick?: () => void;
  /** Songs your review put into the playlist, and those you said aren't in your library. */
  addedInReview?: number;
  notInLibrary?: UnmatchedSong[];
  /** Close matches nobody has looked at yet: they may well be in your library. */
  toReview?: UnmatchedSong[];
}

export function ConfirmationStep({ importResult, playlistName, onReviewClick, addedInReview = 0, notInLibrary = [], toReview = [] }: ConfirmationStepProps) {
  const { matchReport, createdPlaylistId } = importResult;
  const hasWarnings = matchReport.summary.noMatch > 0 || importResult.parseWarnings.length > 0;
  // Everything that isn't in the playlist and could be downloaded. Those still to review come last, and only if you
  // tick them: a download would often be a second copy.
  const missingCount = (importResult.unmatchedSongs?.length ?? 0) + notInLibrary.length;
  const unmatchedSongs: UnmatchedSong[] = [...(importResult.unmatchedSongs || []), ...notInLibrary, ...toReview];
  const hasUnmatchedSongs = missingCount > 0;
  const matchedTotal = matchReport.summary.matched + addedInReview;
  const mostlyMissing = matchReport.summary.total > 0 && matchedTotal < matchReport.summary.total / 2;

  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [selectedSongs, setSelectedSongs] = useState<Set<number>>(new Set());
  const [hasQueuedDownloads, setHasQueuedDownloads] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [downloadErrorMessage, setDownloadErrorMessage] = useState<string | null>(null);
  // Lidarr = album-based acquisition; YouTube = per-song MeTube fallback (#145),
  // for the misses Lidarr can't get (e.g. "artist has 0 albums").
  const [downloadService, setDownloadService] = useState<'lidarr' | 'youtube'>('lidarr');

  const handleOpenDownloadDialog = () => {
    setSelectedSongs(new Set(unmatchedSongs.slice(0, missingCount).keys()));
    setDownloadDialogOpen(true);
  };

  const handleToggleSong = (index: number) => {
    const newSelected = new Set(selectedSongs);
    if (newSelected.has(index)) {
      newSelected.delete(index);
    } else {
      newSelected.add(index);
    }
    setSelectedSongs(newSelected);
  };

  const handleSelectAll = () => {
    if (selectedSongs.size === unmatchedSongs.length) {
      setSelectedSongs(new Set());
    } else {
      setSelectedSongs(new Set(unmatchedSongs.map((_, i) => i)));
    }
  };

  const handleStartDownload = async () => {
    if (selectedSongs.size === 0) {
      toast.error('No songs selected');
      return;
    }

    setIsDownloading(true);

    try {
      const songsToDownload = Array.from(selectedSongs).map(i => unmatchedSongs[i]);

      // YouTube path: per-song MeTube fallback (#145). Fire-and-poll happens
      // server-side; here we just start the job and report it.
      if (downloadService === 'youtube') {
        const response = await fetch('/api/downloads/youtube-fallback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Send the explicit selected tracks; the route prefers `tracks` over
          // `importJobId` anyway, so passing the job id here would be dead weight.
          body: JSON.stringify({
            tracks: songsToDownload,
          }),
        });

        if (!response.ok) {
          let errorMessage = 'Failed to start YouTube downloads';
          try {
            const error = await response.json();
            errorMessage = error.message || error.error || errorMessage;
          } catch {
            /* non-JSON */
          }
          throw new Error(errorMessage);
        }

        const data = await response.json();
        const started = data.data?.total ?? songsToDownload.length;

        toast.success(`Sent ${started} song${started !== 1 ? 's' : ''} to YouTube`, {
          description: 'Downloading one at a time via MeTube. Landed files flow through Picard → library rescan.',
          duration: 8000,
        });

        setHasQueuedDownloads(true);
        setQueuedCount(started);
        setDownloadDialogOpen(false);
        return;
      }

      const response = await fetch('/api/downloads/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          importJobId: importResult.importJobId,
          service: 'lidarr',
          songs: songsToDownload,
        }),
      });

      if (!response.ok) {
        let errorMessage = 'Failed to queue downloads';
        try {
          const error = await response.json();
          errorMessage = error.message || errorMessage;
        } catch {
          // Response was not JSON (might be HTML error page)
          const text = await response.text().catch(() => '');
          if (text.includes('<!DOCTYPE') || text.includes('<html')) {
            errorMessage = `Server error (${response.status}): The download service may be unavailable`;
          } else if (text) {
            errorMessage = text.substring(0, 200);
          }
        }
        throw new Error(errorMessage);
      }

      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error('Invalid response from server - expected JSON');
      }
      // The route answers 202 right away and queues to Lidarr in the background,
      // so it can only tell us how many songs it accepted — not how many Lidarr
      // found. (It used to be read as `result.queued`, which is undefined here.)
      const result = data.data as { totalSongs: number; status: string };
      const accepted = result.totalSongs ?? songsToDownload.length;

      toast.success(`Sending ${accepted} songs to Lidarr`, {
        description: 'This runs in the background. Some songs may not be found. Rescan your library after downloads finish, then re-import to match the new songs.',
        duration: 8000,
      });

      // Mark downloads as queued
      setHasQueuedDownloads(true);
      setQueuedCount(accepted);
      setDownloadDialogOpen(false);
    } catch (error) {
      toast.error('Download failed', {
        description: error instanceof Error ? error.message : 'Unknown error',
      });
    } finally {
      setIsDownloading(false);
    }
  };

  const stats: { label: string; value: number; tone?: string }[] = [
    { label: 'Total', value: matchReport.summary.total },
    { label: 'Matched', value: matchedTotal, tone: 'text-success' },
    ...(toReview.length ? [{ label: 'To review', value: toReview.length, tone: 'text-warning' }] : []),
    ...(hasUnmatchedSongs
      ? [hasQueuedDownloads
          ? { label: 'Sent', value: queuedCount, tone: 'text-success' }
          : { label: 'Missing', value: missingCount }]
      : []),
  ];

  return (
    <div className="space-y-4 md:space-y-5">
      {/* Headline */}
      <div className="flex items-start gap-3">
        <span className={`grid size-11 shrink-0 place-items-center rounded-full ${mostlyMissing ? 'bg-warning/15' : 'bg-success/15'}`}>
          {mostlyMissing ? (
            <AlertTriangle className="size-5 text-warning" aria-hidden />
          ) : (
            <CheckCircle2 className="size-5 text-success" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1 pt-0.5">
          <h3 className="text-[15px] font-semibold leading-5">
            {mostlyMissing
              ? `Only ${matchedTotal} of ${matchReport.summary.total} songs are in your library`
              : hasUnmatchedSongs
                ? `${matchedTotal} of ${matchReport.summary.total} songs added`
                : toReview.length
                  ? `${toReview.length} song${toReview.length !== 1 ? 's' : ''} to review`
                  : 'Every song is in'}
          </h3>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {hasUnmatchedSongs
              ? `${missingCount} song${missingCount !== 1 ? 's' : ''} aren't in your library yet. Download them below, rescan, then import again to add them.`
              : toReview.length
                ? 'They look like songs in your library. Say which ones they are, and they go into the playlist.'
                : 'Your playlist is ready to play.'}
          </p>
        </div>
      </div>

      {/* Playlist */}
      <div className="flex items-center gap-3 rounded-2xl bg-foreground/[0.04] p-3">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary/15 text-primary">
          <ListMusic className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold">{playlistName}</p>
          <p className="text-[13px] text-muted-foreground">
            {matchedTotal} songs added{createdPlaylistId ? ' · new playlist in Library' : ''}
          </p>
        </div>
      </div>

      {/* Counts: one strip, no boxes */}
      <dl className="flex divide-x divide-foreground/10 rounded-2xl bg-foreground/[0.04] py-2.5">
        {stats.map((st) => (
          <div key={st.label} className="flex min-w-0 flex-1 flex-col items-center px-1">
            <dd className={`text-[20px] font-bold leading-6 tabular-nums ${st.tone ?? ''}`}>{st.value}</dd>
            <dt className="truncate text-[11px] text-muted-foreground">{st.label}</dt>
          </div>
        ))}
      </dl>

      {toReview.length > 0 && onReviewClick && (
        <Button variant="outline" className="w-full gap-2" onClick={onReviewClick}>
          <Eye className="h-4 w-4" aria-hidden />
          Review {toReview.length} close match{toReview.length !== 1 ? 'es' : ''}
        </Button>
      )}

      {/* Download Missing Songs Section */}
      {hasUnmatchedSongs && (
        <div className={`space-y-3 rounded-2xl p-3 ${
          hasQueuedDownloads ? 'bg-success/10' : downloadFailed ? 'bg-destructive/10' : 'bg-primary/10'
        }`}>
          <div className="flex items-start gap-3">
            <Download className={`mt-0.5 size-5 shrink-0 ${
              hasQueuedDownloads ? 'text-success' : downloadFailed ? 'text-destructive' : 'text-primary'
            }`} aria-hidden />
            <p className="min-w-0 flex-1 text-[13px]">
              {hasQueuedDownloads ? (
                <>
                  <span className="font-semibold text-success">{queuedCount} songs sent</span>
                  <span className="text-muted-foreground"> for download</span>
                </>
              ) : downloadFailed ? (
                <>
                  <span className="font-semibold text-destructive">Download failed</span>
                  <span className="mt-0.5 block truncate text-muted-foreground">
                    {downloadErrorMessage || 'Could not find songs in Lidarr'}
                  </span>
                </>
              ) : (
                <>
                  <span className="font-semibold">{missingCount} song{missingCount !== 1 ? 's' : ''} not in your library</span>
                  <span className="mt-0.5 block text-muted-foreground">
                    Send them to Lidarr (full albums) or YouTube (single tracks).
                  </span>
                </>
              )}
            </p>
          </div>
          <Button
            className="w-full gap-2"
            variant={hasQueuedDownloads ? 'outline' : downloadFailed ? 'destructive' : 'default'}
            onClick={() => {
              if (downloadFailed) {
                setDownloadFailed(false);
                setDownloadErrorMessage(null);
              }
              handleOpenDownloadDialog();
            }}
          >
            <Download className="h-4 w-4" aria-hidden />
            {hasQueuedDownloads ? 'Download again' : downloadFailed ? 'Retry' : 'Download missing'}
          </Button>
        </div>
      )}

      {/* Warnings */}
      {hasWarnings && !hasUnmatchedSongs && (
        <Alert className="rounded-2xl">
          <AlertTriangle className="h-4 w-4" aria-hidden />
          <AlertDescription className="text-[13px]">
            <span className="font-medium">Notes: </span>
            {matchReport.summary.noMatch > 0 && (
              <span>{matchReport.summary.noMatch} song{matchReport.summary.noMatch !== 1 ? 's' : ''} not found. </span>
            )}
            {importResult.parseWarnings.map((warning, i) => (
              <span key={i}>{warning}. </span>
            ))}
          </AlertDescription>
        </Alert>
      )}

      {/* Download Dialog */}
      <Dialog open={downloadDialogOpen} onOpenChange={setDownloadDialogOpen}>
        <DialogContent
          sheet
          className="flex max-h-[min(85vh,640px)] w-[calc(100%-2rem)] flex-col gap-3 overflow-hidden p-4 sm:w-auto sm:max-w-[460px]"
        >
          <DialogHeader className="flex-shrink-0 space-y-1">
            <DialogTitle>Download missing songs</DialogTitle>
            <DialogDescription className="text-[13px]">
              {downloadService === 'lidarr'
                ? 'Find full albums via Lidarr.'
                : 'Grab each song straight from YouTube via MeTube — for tracks Lidarr can’t get.'}
            </DialogDescription>
          </DialogHeader>

          {/* Service selector: Lidarr (albums) vs YouTube (per-song fallback) */}
          <div role="radiogroup" aria-label="Download from" className="grid flex-shrink-0 grid-cols-2 gap-1 rounded-full bg-foreground/[0.06] p-1">
            {(['lidarr', 'youtube'] as const).map((svc) => (
              <button
                key={svc}
                type="button"
                role="radio"
                aria-checked={downloadService === svc}
                onClick={() => setDownloadService(svc)}
                className={`h-9 rounded-full text-[13px] font-semibold transition-colors duration-200 ${
                  downloadService === svc ? 'bg-foreground text-background' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {svc === 'lidarr' ? 'Lidarr' : 'YouTube'}
              </button>
            ))}
          </div>

          {/* Song Selection */}
          {unmatchedSongs.length > 0 && (
            <div className="flex min-h-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-shrink-0 items-center justify-between px-1">
                <span className="text-[13px] font-semibold text-muted-foreground">
                  {selectedSongs.size} of {unmatchedSongs.length} selected
                </span>
                <button type="button" onClick={handleSelectAll} className="h-9 px-1 text-[13px] font-semibold text-primary">
                  {selectedSongs.size === unmatchedSongs.length ? 'Select none' : 'Select all'}
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-2xl bg-foreground/[0.04] p-1">
                {unmatchedSongs.map((song, index) => (
                  <label
                    key={index}
                    className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-2.5 py-1.5 hover:bg-foreground/5"
                  >
                    <Checkbox
                      checked={selectedSongs.has(index)}
                      onCheckedChange={() => handleToggleSong(index)}
                      className="h-5 w-5 flex-shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-medium">{song.title}</span>
                      <span className="block truncate text-[13px] text-muted-foreground">
                        {song.artist}{index >= missingCount ? ' · not reviewed yet' : ''}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <p className="flex-shrink-0 px-1 text-xs text-muted-foreground">
            {downloadService === 'youtube'
              ? 'Downloads one at a time and checks each match. Retag in Picard, then rescan the library to add them.'
              : 'Add the songs to the playlist after the library rescans.'}
          </p>

          <DialogFooter className="flex-shrink-0 gap-2 border-t pt-3">
            <Button variant="outline" onClick={() => setDownloadDialogOpen(false)} className="hidden sm:inline-flex">
              Cancel
            </Button>
            <Button onClick={handleStartDownload} disabled={isDownloading || selectedSongs.size === 0} className="w-full gap-2 sm:w-auto">
              {isDownloading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  {downloadService === 'youtube' ? 'Starting…' : 'Queueing…'}
                </>
              ) : (
                <>
                  <Download className="h-4 w-4" aria-hidden />
                  {downloadService === 'youtube' ? `Send ${selectedSongs.size} to YouTube` : `Queue ${selectedSongs.size} in Lidarr`}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
