import { createFileRoute } from '@tanstack/react-router'
import { loginRedirect } from '~/lib/auth/login-redirect';
import { useState, useEffect, useMemo, useCallback } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { PageLayout } from '@/components/ui/page-layout'
import { toast } from '@/lib/toast'
import { AlertCircle, CheckCircle, Clock, Download, FileDown, History, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DlRow, DlSection, EmptyCard, GlassCard, PillLink, RowIcon, RowList } from '@/components/downloads/glass-downloads'
import { exportDownloadHistory, clearDownloadHistory } from '@/lib/services/lidarr'
import {
  type DownloadHistoryItem,
  type HistoryPagination,
  formatFileSize,
  formatDate,
  calculateHistoryStats,
} from '@/lib/utils/downloads'

export const Route = createFileRoute('/downloads/history')({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: DownloadHistoryPage,
})

function DownloadHistoryPage() {
  const [history, setHistory] = useState<DownloadHistoryItem[]>([])
  const [pagination, setPagination] = useState<HistoryPagination | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isClearing, setIsClearing] = useState(false)

  const fetchHistory = useCallback(async (page: number = 1, append: boolean = false) => {
    try {
      // Fetch from status endpoint which has richer data
      const response = await fetch(`/api/lidarr/status?historyPage=${page}&historyPageSize=50`)
      if (!response.ok) {
        throw new Error('Failed to fetch download status')
      }
      const data = await response.json()
      if (append) {
        setHistory(prev => [...prev, ...(data.history || [])])
      } else {
        setHistory(data.history || [])
      }
      setPagination(data.historyPagination || null)
    } catch (error) {
      console.error('Error fetching download history:', error)
      toast.error('Failed to fetch download history')
    } finally {
      setIsLoading(false)
      setIsRefreshing(false)
      setIsLoadingMore(false)
    }
  }, [])

  // Memoize statistics to avoid recalculating on every render
  const stats = useMemo(() => calculateHistoryStats(history), [history])

  const handleExportHistory = async () => {
    setIsExporting(true)
    try {
      const csvContent = await exportDownloadHistory()
      const blob = new Blob([csvContent], { type: 'text/csv' })
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `lidarr-history-${new Date().toISOString().split('T')[0]}.csv`
      document.body.appendChild(a)
      a.click()
      window.URL.revokeObjectURL(url)
      document.body.removeChild(a)
      toast.success('Download history exported successfully')
    } catch (error) {
      console.error('Error exporting history:', error)
      toast.error('Failed to export download history')
    } finally {
      setIsExporting(false)
    }
  }

  const handleClearHistory = async () => {
    if (!confirm('Are you sure you want to clear all download history? This action cannot be undone.')) {
      return
    }

    setIsClearing(true)
    try {
      const success = await clearDownloadHistory()
      if (success) {
        setHistory([])
        toast.success('Download history cleared successfully')
      } else {
        toast.error('Failed to clear download history')
      }
    } catch (error) {
      console.error('Error clearing history:', error)
      toast.error('Failed to clear download history')
    } finally {
      setIsClearing(false)
    }
  }

  const handleRefresh = () => {
    setIsRefreshing(true)
    fetchHistory(1, false)
  }

  const handleLoadMore = () => {
    if (!pagination?.hasMore || isLoadingMore) return
    setIsLoadingMore(true)
    fetchHistory(pagination.page + 1, true)
  }

  useEffect(() => {
    fetchHistory(1, false)
  }, [fetchHistory])

  const stats4 = [
    { label: 'Completed', value: stats.completedCount, tone: 'text-success' },
    { label: 'Grabbed', value: stats.grabbedCount, tone: 'text-(--aidj-amber)' },
    { label: 'Failed', value: stats.failedCount, tone: 'text-destructive' },
    { label: 'Total size', value: formatFileSize(stats.totalSize), tone: '' },
  ]
  const done = (st: string) => st === 'completed' || st === 'downloaded' || st === 'imported'

  return (
    <PageLayout
      title="Download history"
      description="Everything Lidarr brought in"
      backLink="/downloads"
      backLabel="Downloads"
      actions={
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="glass-flat inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold disabled:opacity-60 [-webkit-tap-highlight-color:transparent]"
          >
            <RefreshCw className={cn('size-4', isRefreshing && 'animate-spin')} />
            Refresh
          </button>
          <PillLink to="/downloads/status">
            <Clock className="size-4" />
            Queue
          </PillLink>
        </div>
      }
    >
      {isLoading ? (
        <RowList>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-center gap-3 py-2.5">
              <Skeleton className="size-12 rounded-xl" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            </div>
          ))}
        </RowList>
      ) : history.length > 0 ? (
        <>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {stats4.map(({ label, value, tone }) => (
              <GlassCard key={label} className="px-4 py-3">
                <div className={cn('font-display text-2xl font-extrabold tabular-nums', tone)}>{value}</div>
                <p className="text-xs font-semibold text-muted-foreground">{label}</p>
              </GlassCard>
            ))}
          </div>

          <DlSection
            title="Recent"
            aside={pagination?.totalRecords ? `${history.length} of ${pagination.totalRecords.toLocaleString()}` : history.length}
          >
            <RowList>
              {history.map((item) => (
                <DlRow
                  key={item.id}
                  lead={
                    <RowIcon className={item.status === 'failed' ? 'text-destructive' : done(item.status) ? 'text-success' : 'text-(--aidj-amber)'}>
                      {item.status === 'failed' ? <AlertCircle className="size-5" /> : done(item.status) ? <CheckCircle className="size-5" /> : <Download className="size-5" />}
                    </RowIcon>
                  }
                  title={item.artistName}
                  sub={
                    item.errorMessage ? (
                      <span className="text-destructive">{item.errorMessage}</span>
                    ) : (
                      [item.status, item.size ? formatFileSize(item.size) : null, formatDate(item.completedAt || item.addedAt)].filter(Boolean).join(' · ')
                    )
                  }
                />
              ))}
            </RowList>
            {pagination?.hasMore && (
              <button
                type="button"
                onClick={handleLoadMore}
                disabled={isLoadingMore}
                className="glass-flat mx-auto mt-3 flex h-11 items-center gap-2 rounded-full px-5 text-sm font-semibold disabled:opacity-60"
              >
                {isLoadingMore && <Loader2 className="size-4 animate-spin" />}
                {isLoadingMore ? 'Loading…' : `Show more (${(pagination.totalRecords - history.length).toLocaleString()})`}
              </button>
            )}
          </DlSection>

          <DlSection title="Manage">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleExportHistory}
                disabled={isExporting}
                className="glass-flat inline-flex h-11 items-center gap-2 rounded-full px-4 text-sm font-semibold disabled:opacity-60"
              >
                <FileDown className="size-4" />
                {isExporting ? 'Exporting…' : 'Export CSV'}
              </button>
              <button
                type="button"
                onClick={handleClearHistory}
                disabled={isClearing}
                className="inline-flex h-11 items-center gap-2 rounded-full border border-destructive/30 bg-destructive/10 px-4 text-sm font-semibold text-destructive disabled:opacity-60"
              >
                <Trash2 className="size-4" />
                {isClearing ? 'Clearing…' : 'Clear history'}
              </button>
            </div>
          </DlSection>
        </>
      ) : (
        <EmptyCard icon={<History className="size-10" />} title="No history yet">
          Downloads show up here once Lidarr finishes them.
        </EmptyCard>
      )}
    </PageLayout>
  )
}
