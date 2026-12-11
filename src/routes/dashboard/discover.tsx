/**
 * Discovery Feed Page
 *
 * Personalized music discovery feed with time-based recommendations.
 * Shows content tailored to user's listening patterns and current time of day.
 */

import { createFileRoute } from "@tanstack/react-router";
import { loginRedirect } from "~/lib/auth/login-redirect";
import { Suspense, lazy, useCallback } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { PageLayout } from '@/components/ui/page-layout';
import { useAudioStore } from '@/lib/stores/audio';
import { getSongsByIds } from '@/lib/services/navidrome';
import { toast } from '@/lib/toast';

// Lazy load the discovery feed component
const DiscoveryFeed = lazy(() =>
  import('@/components/discovery-feed').then(m => ({ default: m.DiscoveryFeed }))
);

export const Route = createFileRoute("/dashboard/discover")({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) {
      throw loginRedirect(location);
    }
  },
  component: DiscoverPage,
});

function DiscoverPage() {
  const { playNow, addToQueueNext, addToQueueEnd } = useAudioStore();

  const handlePlaySong = useCallback(async (songId: string) => {
    try {
      const songs = await getSongsByIds([songId]);
      if (songs.length > 0) {
        playNow(songs[0].id, songs[0]);
      } else {
        toast.error('Song not found in library');
      }
    } catch {
      toast.error('Failed to load song');
    }
  }, [playNow]);

  const handleQueueSong = useCallback(async (songId: string, position: 'next' | 'end') => {
    try {
      const songs = await getSongsByIds([songId]);
      if (songs.length > 0) {
        if (position === 'next') {
          addToQueueNext(songs);
        } else {
          addToQueueEnd(songs);
        }
      } else {
        toast.error('Song not found in library');
      }
    } catch {
      toast.error('Failed to load song');
    }
  }, [addToQueueNext, addToQueueEnd]);

  return (
    <PageLayout
      title="Discover"
      description="Picks for right now, from how you listen"
    >
      <div className="mx-auto w-full max-w-3xl">
        <Suspense fallback={<DiscoveryFeedSkeleton />}>
          <DiscoveryFeed
            onPlaySong={handlePlaySong}
            onQueueSong={handleQueueSong}
          />
        </Suspense>
      </div>
    </PageLayout>
  );
}

/**
 * Skeleton loader for the discovery feed
 */
function DiscoveryFeedSkeleton() {
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-4 w-56" />
      </div>
      <div className="flex gap-2">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-9 w-24 rounded-full" />
        ))}
      </div>
      <div className="glass-surface divide-y divide-foreground/[0.07] rounded-[20px] px-4 py-1">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex items-center gap-3 py-3">
            <Skeleton className="size-12 rounded-md" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default DiscoverPage;
