/**
 * Analytics Dashboard Route
 * Tabbed layout: Overview | Discovery | Mood Timeline
 */

import { createFileRoute } from '@tanstack/react-router';
import { AnalyticsDashboard } from '../../components/recommendations/AnalyticsDashboard';
import { AdvancedDiscoveryAnalytics } from '../../components/recommendations/AdvancedDiscoveryAnalytics';
import { PageLayout } from '@/components/ui/page-layout';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Skeleton } from '@/components/ui/skeleton';
import { lazy, Suspense, useState } from 'react';
import { RefreshCw, Download } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useGlassUi } from '@/lib/hooks/useGlassUi';
import { useQueryClient } from '@tanstack/react-query';

const MoodTimelineDashboard = lazy(
  () => import('../../components/recommendations/MoodTimelineDashboard')
);

export const Route = createFileRoute('/dashboard/analytics')({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (search.tab as 'overview' | 'discovery' | 'mood-timeline') || 'overview',
  }),
  component: AnalyticsPage,
});

function AnalyticsPage() {
  const { tab } = Route.useSearch();
  const glass = useGlassUi();
  const [period, setPeriod] = useState<'30d' | '90d' | '1y'>('30d');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const queryClient = useQueryClient();

  const handleRefresh = async () => {
    setIsRefreshing(true);
    await queryClient.invalidateQueries({ queryKey: ['discovery-analytics'] });
    setIsRefreshing(false);
  };

  const handleExport = async () => {
    try {
      const response = await fetch(`/api/recommendations/discovery-analytics?period=${period}`);
      const data = await response.json();

      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `discovery-analytics-${period}-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Failed to export analytics:', error);
    }
  };

  const pill = 'glass-flat inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold disabled:opacity-60 [-webkit-tap-highlight-color:transparent]';
  const PERIODS = [
    { value: '30d', label: '30 days' },
    { value: '90d', label: '90 days' },
    { value: '1y', label: 'Year' },
  ] as const;

  return (
    <PageLayout
      title="Music Analytics"
      description="How your taste is moving"
      backLink="/dashboard"
      backLabel="Dashboard"
      wide
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <div role="radiogroup" aria-label="Period" className="glass-flat flex h-9 rounded-full p-0.5">
            {PERIODS.map((p) => (
              <button
                key={p.value}
                type="button"
                role="radio"
                aria-checked={period === p.value}
                onClick={() => setPeriod(p.value)}
                className={cn(
                  'rounded-full px-3 text-[13px] font-semibold transition-colors',
                  period === p.value ? 'bg-foreground text-background' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
          {tab === 'discovery' && (
            <>
              <button type="button" onClick={handleRefresh} disabled={isRefreshing} className={pill}>
                <RefreshCw className={cn('size-4', isRefreshing && 'animate-spin')} />
                Refresh
              </button>
              <button type="button" onClick={handleExport} className={pill}>
                <Download className="size-4" />
                Export
              </button>
            </>
          )}
        </div>
      }
    >
      <Tabs defaultValue={tab} className={cn('w-full', glass && 'glass-insights')}>
        <TabsList className="h-auto w-full justify-start gap-2 overflow-x-auto bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {[
            ['overview', 'Overview'],
            ['discovery', 'Discovery'],
            ['mood-timeline', 'Mood timeline'],
          ].map(([value, label]) => (
            <TabsTrigger
              key={value}
              value={value}
              className="glass-flat h-9 flex-none rounded-full px-4 text-[13px] font-semibold text-foreground/80 shadow-none data-[state=active]:border-transparent data-[state=active]:bg-foreground data-[state=active]:text-background data-[state=active]:shadow-none"
            >
              {label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="overview" className="mt-4 space-y-4">
          <AnalyticsDashboard period={period} />
        </TabsContent>

        <TabsContent value="discovery" className="mt-4 space-y-4">
          <AdvancedDiscoveryAnalytics period={period} />
        </TabsContent>

        <TabsContent value="mood-timeline" className="mt-4 space-y-4">
          <Suspense
            fallback={
              <div className="space-y-4 sm:space-y-6">
                <Skeleton className="h-10 sm:h-12 w-full" />
                <Skeleton className="h-[300px] sm:h-[500px] w-full" />
              </div>
            }
          >
            <MoodTimelineDashboard />
          </Suspense>
        </TabsContent>
      </Tabs>
    </PageLayout>
  );
}
