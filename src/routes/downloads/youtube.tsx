import { createFileRoute, Link } from '@tanstack/react-router';
import { loginRedirect } from '~/lib/auth/login-redirect';
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Skeleton } from '@/components/ui/skeleton';
import { PageLayout } from '@/components/ui/page-layout';
import { toast } from '@/lib/toast';
import { Youtube, Download, Music, Video, List, Trash2, CheckCircle, AlertCircle, Loader2, Info, Clock, Link as LinkIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Banner, DlRow, DlSection, EmptyCard, GlassCard, PillLink, RowIcon, RowList, rowButton, rowIconButton } from '@/components/downloads/glass-downloads';
import { queryKeys, queryPresets, createSmartPollingInterval } from '@/lib/query';

export const Route = createFileRoute('/downloads/youtube')({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: YouTubeDownloadPage,
});

interface MeTubeStatus {
  connected: boolean;
  version?: string;
  error?: string;
  history: Array<{
    id: string;
    title: string;
    url: string;
    status: 'finished' | 'error';
    filename?: string;
    folder?: string;
    timestamp?: string;
  }>;
  queue: Record<string, {
    id: string;
    title: string;
    url: string;
    status: string;
    percent?: number;
    speed?: string;
    eta?: string;
  }>;
  done: Record<string, unknown>;
  stats: {
    totalInQueue: number;
    totalCompleted: number;
    totalHistory: number;
  };
}

function YouTubeDownloadPage() {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [format, setFormat] = useState<'mp3' | 'mp4'>('mp3');
  const [isPlaylist, setIsPlaylist] = useState(false);

  // Fetch MeTube status with smart polling
  // - Polls every 5 seconds when tab is visible
  // - Polls every 15 seconds when tab is in background
  // - Stops polling when offline
  const { data: status, isLoading: statusLoading, error: statusError } = useQuery<MeTubeStatus>({
    queryKey: queryKeys.downloads.youtube.status(),
    queryFn: async () => {
      const res = await fetch('/api/metube/status');
      if (!res.ok) throw new Error('Failed to fetch MeTube status');
      return res.json();
    },
    // Smart polling: slower when tab is in background, stops when offline
    refetchInterval: createSmartPollingInterval(5000, {
      backgroundMultiplier: 3, // 15s in background
      maxInterval: 30000,
      stopWhenOffline: true,
    }),
    ...queryPresets.realtime,
  });

  // Add download mutation
  const addDownload = useMutation({
    mutationFn: async (data: { url: string; format: 'mp3' | 'mp4'; isPlaylist: boolean }) => {
      const res = await fetch('/api/metube/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.message || 'Failed to add download');
      }
      return res.json();
    },
    onSuccess: () => {
      toast.success('Download added to queue');
      setUrl('');
      queryClient.invalidateQueries({ queryKey: queryKeys.downloads.youtube.status() });
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });

  // Delete download mutation
  const deleteDownload = useMutation({
    mutationFn: async (ids: string[]) => {
      const res = await fetch('/api/metube/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, where: 'done' }),
      });
      if (!res.ok) throw new Error('Failed to delete');
      return res.json();
    },
    onSuccess: () => {
      toast.success('Deleted from history');
      queryClient.invalidateQueries({ queryKey: queryKeys.downloads.youtube.status() });
    },
    onError: () => {
      toast.error('Failed to delete');
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;

    // Auto-detect if it's a playlist URL
    const isPlaylistUrl = url.includes('list=') || url.includes('/playlist');
    addDownload.mutate({ url: url.trim(), format, isPlaylist: isPlaylist || isPlaylistUrl });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSubmit(e);
    }
  };

  const queued = Object.values(status?.queue ?? {});
  const history = Array.isArray(status?.history) ? status.history : [];
  const configure = (
    <Link to="/settings" search={{ tab: 'services' }} className="shrink-0 text-[13px] font-bold underline underline-offset-4">
      Set up
    </Link>
  );

  return (
    <PageLayout
      title="YouTube & SoundCloud"
      description="Paste a link; MeTube saves the audio"
      backLink="/downloads"
      backLabel="Downloads"
      actions={
        <PillLink to="/downloads/status">
          <Clock className="size-4" />
          Lidarr queue
        </PillLink>
      }
    >
      {statusError ? (
        <Banner tone="bad" icon={<AlertCircle className="size-5" />} action={configure}>
          MeTube isn&apos;t set up or can&apos;t be reached.
        </Banner>
      ) : status && !status.connected ? (
        <Banner tone="warn" icon={<AlertCircle className="size-5" />} action={configure}>
          {status.error || 'MeTube connection failed'}
        </Banner>
      ) : null}

      <GlassCard className="space-y-3">
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="glass-flat flex h-12 items-center gap-2 rounded-2xl pl-3.5 pr-1.5">
            <LinkIcon className="size-[18px] shrink-0 text-muted-foreground" />
            <input
              type="url"
              inputMode="url"
              enterKeyHint="go"
              aria-label="Link to download"
              placeholder="youtube.com/watch?v=… or a SoundCloud link"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={addDownload.isPending || !status?.connected}
              className="min-w-0 flex-1 bg-transparent text-[15px] font-semibold outline-none placeholder:font-medium placeholder:text-foreground/60"
            />
            <button type="submit" className={rowButton} disabled={addDownload.isPending || !url.trim() || !status?.connected}>
              {addDownload.isPending ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
              Get
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div role="radiogroup" aria-label="Format" className="glass-flat flex h-9 rounded-full p-0.5">
              {(['mp3', 'mp4'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={format === f}
                  onClick={() => setFormat(f)}
                  className={cn(
                    'flex items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold transition-colors',
                    format === f ? 'bg-foreground text-background' : 'text-muted-foreground',
                  )}
                >
                  {f === 'mp3' ? <Music className="size-3.5" /> : <Video className="size-3.5" />}
                  {f === 'mp3' ? 'Audio' : 'Video'}
                </button>
              ))}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={isPlaylist}
              onClick={() => setIsPlaylist(!isPlaylist)}
              className={cn(
                'flex h-9 items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold transition-colors',
                isPlaylist ? 'bg-foreground text-background' : 'glass-flat text-muted-foreground',
              )}
            >
              <List className="size-3.5" />
              Whole playlist
            </button>
            {status?.connected && (
              <span className="ml-auto flex items-center gap-1.5 text-xs font-semibold text-success">
                <span className="size-2 rounded-full bg-current" />
                MeTube {status.version ? `v${status.version}` : 'connected'}
              </span>
            )}
          </div>
        </form>
        <p className="text-xs text-muted-foreground">YouTube, SoundCloud, Bandcamp, Vimeo and Dailymotion.</p>
      </GlassCard>

      {statusLoading ? (
        <RowList>
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-3 py-2.5">
              <Skeleton className="size-12 rounded-xl" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            </div>
          ))}
        </RowList>
      ) : null}

      {queued.length > 0 && (
        <DlSection title="Downloading" aside={queued.length}>
          <RowList>
            {queued.map((item) => (
              <DlRow
                key={item.id}
                lead={
                  <RowIcon className="text-primary">
                    <Loader2 className="size-5 animate-spin" />
                  </RowIcon>
                }
                title={item.title || 'Downloading…'}
                sub={[item.status, item.percent !== undefined && `${Math.round(item.percent)}%`, item.speed, item.eta && `${item.eta} left`].filter(Boolean).join(' · ')}
                progress={item.percent}
              />
            ))}
          </RowList>
        </DlSection>
      )}

      {history.length > 0 && (
        <DlSection title="Recent" aside={history.length}>
          <RowList>
            {history.slice(0, 20).map((item) => (
              <DlRow
                key={item.id}
                lead={
                  <RowIcon className={item.status === 'finished' ? 'text-success' : 'text-destructive'}>
                    {item.status === 'finished' ? <CheckCircle className="size-5" /> : <AlertCircle className="size-5" />}
                  </RowIcon>
                }
                title={item.title}
                sub={item.filename || (item.status === 'finished' ? 'Saved' : 'Failed')}
                trailing={
                  <button
                    type="button"
                    className={rowIconButton}
                    aria-label={`Remove ${item.title} from the list`}
                    onClick={() => deleteDownload.mutate([item.id])}
                    disabled={deleteDownload.isPending}
                  >
                    <Trash2 className="size-4" />
                  </button>
                }
              />
            ))}
          </RowList>
        </DlSection>
      )}

      {status && history.length === 0 && queued.length === 0 && (
        <EmptyCard icon={<Youtube className="size-10" />} title="No downloads yet">
          Paste a link above to save its audio.
        </EmptyCard>
      )}

      <Banner tone="info" icon={<Info className="size-5" />}>
        <span className="font-normal text-muted-foreground">
          <span className="font-semibold text-foreground">Where files go: </span>
          MeTube saves to its own output folder. Point it inside the folder Navidrome scans (or move files there) and they show up in your library.
        </span>
      </Banner>
    </PageLayout>
  );
}
