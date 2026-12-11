import { createFileRoute, Link } from '@tanstack/react-router'
import { loginRedirect } from '~/lib/auth/login-redirect';
import { useState, useEffect, useCallback, useRef } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { PageLayout } from '@/components/ui/page-layout'
import { toast } from '@/lib/toast'
import { AlertCircle, CheckCircle, ChevronRight, Disc3, Download, EyeOff, History, Loader2, RefreshCw, RotateCcw, Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DlRow, DlSection, EmptyCard, GlassCard, PillLink, RowIcon, RowList, rowIconButton } from '@/components/downloads/glass-downloads'
import {
  type DownloadStatus,
  formatFileSize,
  formatDate,
  STATUS_REFRESH_INTERVAL,
} from '@/lib/utils/downloads'

export const Route = createFileRoute('/downloads/status')({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: DownloadStatusPage,
})

function DownloadStatusPage() {
  const [status, setStatus] = useState<DownloadStatus>({
    queue: [],
    history: [],
    wanted: [],
    stats: {
      totalQueued: 0,
      totalDownloading: 0,
      totalCompleted: 0,
      totalFailed: 0,
      totalWanted: 0,
      totalSize: 0,
    }
  })
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetchStatus = useCallback(async () => {
    try {
      const response = await fetch('/api/lidarr/status')
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || 'Failed to fetch download status')
      }
      const data = await response.json()
      setStatus(data)
    } catch (error) {
      console.error('Error fetching download status:', error)
      toast.error('Failed to fetch download status')
    } finally {
      setIsLoading(false)
      setIsRefreshing(false)
    }
  }, [])

  const handleCancelDownload = async (downloadId: string) => {
    try {
      const response = await fetch('/api/lidarr/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadId }),
      })
      if (response.ok) {
        toast.success('Download cancelled successfully')
        await fetchStatus() // Refresh status
      } else {
        const errorData = await response.json().catch(() => ({}))
        toast.error(errorData.message || 'Failed to cancel download')
      }
    } catch (error) {
      console.error('Error cancelling download:', error)
      toast.error('Failed to cancel download')
    }
  }

  const handleRetryDownload = async (downloadId: string, artistName: string) => {
    try {
      toast.loading(`Retrying download for ${artistName}...`, { id: 'retry-download' })
      const response = await fetch('/api/lidarr/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadId }),
      })
      if (response.ok) {
        toast.success(`Retry initiated for ${artistName}`, { id: 'retry-download' })
        await fetchStatus() // Refresh status
      } else {
        const errorData = await response.json().catch(() => ({}))
        toast.error(errorData.message || 'Failed to retry download', { id: 'retry-download' })
      }
    } catch (error) {
      console.error('Error retrying download:', error)
      toast.error('Failed to retry download', { id: 'retry-download' })
    }
  }

  const handleSearchAlbum = async (albumId: string, albumTitle: string) => {
    try {
      toast.loading(`Searching for "${albumTitle}"...`, { id: 'album-search' })
      const response = await fetch('/api/lidarr/search-album', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ albumId }),
      })

      if (response.ok) {
        toast.success(`Search initiated for "${albumTitle}"`, { id: 'album-search' })
        // Refresh after a short delay to allow search to start
        // Clean up any existing timeout first
        if (searchTimeoutRef.current) {
          clearTimeout(searchTimeoutRef.current)
        }
        searchTimeoutRef.current = setTimeout(() => fetchStatus(), 2000)
      } else {
        const data = await response.json()
        toast.error(data.message || 'Failed to search', { id: 'album-search' })
      }
    } catch (error) {
      console.error('Error searching album:', error)
      toast.error('Failed to trigger search', { id: 'album-search' })
    }
  }

  const handleUnmonitorAlbum = async (albumId: string, albumTitle: string) => {
    try {
      toast.loading(`Unmonitoring "${albumTitle}"...`, { id: 'unmonitor-album' })
      const response = await fetch('/api/lidarr/unmonitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ albumId }),
      })

      if (response.ok) {
        toast.success(`"${albumTitle}" unmonitored - it will no longer be downloaded`, { id: 'unmonitor-album' })
        await fetchStatus() // Refresh to remove from wanted list
      } else {
        const data = await response.json()
        toast.error(data.error || 'Failed to unmonitor album', { id: 'unmonitor-album' })
      }
    } catch (error) {
      console.error('Error unmonitoring album:', error)
      toast.error('Failed to unmonitor album', { id: 'unmonitor-album' })
    }
  }

  // Auto-refresh and cleanup
  useEffect(() => {
    fetchStatus()
    const interval = setInterval(fetchStatus, STATUS_REFRESH_INTERVAL)
    return () => {
      clearInterval(interval)
      // Clean up search timeout on unmount
      if (searchTimeoutRef.current) {
        clearTimeout(searchTimeoutRef.current)
      }
    }
  }, [fetchStatus])

  const refresh = (
    <button
      type="button"
      onClick={() => {
        setIsRefreshing(true)
        fetchStatus()
      }}
      disabled={isRefreshing}
      className="glass-flat inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold disabled:opacity-60 [-webkit-tap-highlight-color:transparent]"
    >
      <RefreshCw className={cn('size-4', isRefreshing && 'animate-spin')} />
      Refresh
    </button>
  )

  const stats = [
    { label: 'Queued', value: status.stats.totalQueued, tone: 'text-(--aidj-amber)' },
    { label: 'Downloading', value: status.stats.totalDownloading, tone: 'text-info' },
    { label: 'Searching', value: status.stats.totalWanted, tone: 'text-warning' },
    { label: 'Completed', value: status.stats.totalCompleted, tone: 'text-success' },
    { label: 'Failed', value: status.stats.totalFailed, tone: 'text-destructive' },
    { label: 'Total size', value: formatFileSize(status.stats.totalSize), tone: '' },
  ]

  return (
    <PageLayout
      title="Download queue"
      description="What Lidarr is fetching and looking for"
      backLink="/downloads"
      backLabel="Downloads"
      actions={
        <div className="flex flex-wrap gap-2">
          {refresh}
          <PillLink to="/downloads/history">
            <History className="size-4" />
            History
          </PillLink>
        </div>
      }
    >
      {isLoading ? (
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
      ) : (
        <>
          <div className="-mx-4 flex gap-2.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:grid sm:grid-cols-3 sm:px-0 lg:grid-cols-6 [&::-webkit-scrollbar]:hidden">
            {stats.map(({ label, value, tone }) => (
              <GlassCard key={label} className="min-w-[104px] shrink-0 px-4 py-3">
                <div className={cn('font-display text-2xl font-extrabold tabular-nums', tone)}>{value}</div>
                <p className="text-xs font-semibold text-muted-foreground">{label}</p>
              </GlassCard>
            ))}
          </div>

          {status.queue.length > 0 && (
            <DlSection title="Downloading" aside={status.queue.length}>
              <RowList>
                {status.queue.map((item) => (
                  <DlRow
                    key={item.id}
                    lead={
                      <RowIcon className={item.status === 'failed' ? 'text-destructive' : 'text-primary'}>
                        {item.status === 'failed' ? <AlertCircle className="size-5" /> : <Download className="size-5" />}
                      </RowIcon>
                    }
                    title={item.artistName}
                    sub={
                      item.errorMessage ? (
                        <span className="text-destructive">{item.errorMessage}</span>
                      ) : (
                        [
                          item.status,
                          item.progress !== undefined && `${item.progress}%`,
                          item.estimatedCompletion ? `done ${formatDate(item.estimatedCompletion)}` : `added ${formatDate(item.addedAt)}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      )
                    }
                    progress={item.progress}
                    trailing={
                      <div className="flex items-center">
                        {item.status === 'failed' && (
                          <button type="button" className={rowIconButton} aria-label={`Retry ${item.artistName}`} onClick={() => handleRetryDownload(item.id, item.artistName)}>
                            <RotateCcw className="size-4" />
                          </button>
                        )}
                        {(item.status === 'queued' || item.status === 'downloading' || item.status === 'failed') && (
                          <button
                            type="button"
                            className={cn(rowIconButton, 'hover:text-destructive')}
                            aria-label={item.status === 'failed' ? `Remove ${item.artistName}` : `Cancel ${item.artistName}`}
                            onClick={() => handleCancelDownload(item.id)}
                          >
                            <X className="size-4" />
                          </button>
                        )}
                      </div>
                    }
                  />
                ))}
              </RowList>
            </DlSection>
          )}

          {status.wanted.length > 0 && (
            <DlSection
              title="Looking for"
              aside={status.wanted.some((a) => a.searchStatus === 'searching') ? 'Searching now' : `${status.wanted.length} missing`}
            >
              <p className="-mt-1 text-[13px] text-muted-foreground">Albums Lidarr is trying to find on Soulseek.</p>
              <RowList>
                {status.wanted.slice(0, 20).map((album) => {
                  const searching = album.searchStatus === 'searching'
                  const searched = album.searchStatus === 'searched_recently'
                  const state = searching
                    ? { text: 'Searching…', cls: 'text-info' }
                    : album.grabbed
                      ? { text: 'Grabbed', cls: 'text-(--aidj-violet)' }
                      : searched
                        ? { text: 'Searched, waiting for results', cls: 'text-success' }
                        : { text: 'Waiting', cls: 'text-warning' }
                  return (
                    <DlRow
                      key={album.id}
                      lead={
                        <RowIcon className={state.cls}>
                          {searching ? <Loader2 className="size-5 animate-spin" /> : <Disc3 className="size-5" />}
                        </RowIcon>
                      }
                      title={album.title}
                      sub={
                        <>
                          {album.artistName} · <span className={cn('font-semibold', state.cls)}>{state.text}</span>
                          {album.lastSearched && ` · last ${new Date(album.lastSearched).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
                        </>
                      }
                      trailing={
                        <div className="flex items-center">
                          <button
                            type="button"
                            className={rowIconButton}
                            aria-label={`Search again for ${album.title}`}
                            onClick={() => handleSearchAlbum(album.id, album.title)}
                            disabled={searching}
                          >
                            <Search className="size-4" />
                          </button>
                          <button
                            type="button"
                            className={cn(rowIconButton, 'hover:text-destructive')}
                            aria-label={`Stop looking for ${album.title} (unmonitor)`}
                            onClick={() => handleUnmonitorAlbum(album.id, album.title)}
                          >
                            <EyeOff className="size-4" />
                          </button>
                        </div>
                      }
                    />
                  )
                })}
              </RowList>
            </DlSection>
          )}

          {status.history.length > 0 && (
            <Link to="/downloads/history" className="glass-surface group flex items-center gap-3 rounded-[20px] p-4 [-webkit-tap-highlight-color:transparent]">
              <RowIcon className="text-success">
                <CheckCircle className="size-5" />
              </RowIcon>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-semibold">{status.history.length} finished</span>
                <span className="block text-[13px] text-muted-foreground">See everything that came in</span>
              </span>
              <ChevronRight className="size-5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
            </Link>
          )}

          {status.queue.length === 0 && status.history.length === 0 && status.wanted.length === 0 && (
            <EmptyCard icon={<Download className="size-10" />} title="Nothing downloading">
              Find an artist or album on the{' '}
              <Link to="/downloads" search={{ search: '' }} className="font-semibold text-primary underline underline-offset-4">
                Downloads
              </Link>{' '}
              page to get started.
            </EmptyCard>
          )}
        </>
      )}
    </PageLayout>
  )
}
