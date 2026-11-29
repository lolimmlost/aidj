/**
 * Library Growth Page
 *
 * Background discovery system for finding new music based on listening habits.
 * Users can review suggestions and approve them for download via Lidarr.
 */

import { createFileRoute } from "@tanstack/react-router";
import { loginRedirect } from "~/lib/auth/login-redirect";
import { Suspense, lazy } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { PageLayout } from '@/components/ui/page-layout';
import { SettingsLookProvider } from '@/components/settings/settings-ui';
import { useGlassUi } from '@/lib/hooks/useGlassUi';

// Lazy load components
const DiscoverySuggestionsPanel = lazy(() =>
  import('@/components/discovery/DiscoverySuggestionsPanel').then(m => ({
    default: m.DiscoverySuggestionsPanel,
  }))
);

const DiscoverySettings = lazy(() =>
  import('@/components/discovery/DiscoverySettings').then(m => ({
    default: m.DiscoverySettings,
  }))
);

export const Route = createFileRoute("/dashboard/library-growth")({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: LibraryGrowthPage,
});

function LibraryGrowthPage() {
  const glass = useGlassUi();

  return (
    <PageLayout
      title="Library Growth"
      description="New songs picked from how you listen. Approve one and it's fetched for your library."
      wide
    >
      <SettingsLookProvider value={glass ? 'glass' : 'classic'}>
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
          <div className="min-w-0 lg:col-span-2">
            <Suspense fallback={<ListSkeleton />}>
              <DiscoverySuggestionsPanel />
            </Suspense>
          </div>
          <div className="min-w-0 lg:sticky lg:top-6">
            <Suspense fallback={<ListSkeleton rows={4} />}>
              <DiscoverySettings />
            </Suspense>
          </div>
        </div>
      </SettingsLookProvider>
    </PageLayout>
  );
}

/** Loading rows in a glass card, while a panel's code loads. */
function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="glass-surface divide-y divide-foreground/[0.07] rounded-[20px] px-4">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3 py-3">
          <Skeleton className="size-14 rounded-lg" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default LibraryGrowthPage;
