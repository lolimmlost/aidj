/**
 * DiscoveryFeed - Main discovery feed component
 *
 * Displays a personalized feed of music recommendations based on:
 * - Time of day
 * - Listening patterns
 * - User preferences
 * - Historical engagement
 */

import { useEffect, useCallback, memo, useRef } from 'react';
import { cn } from '@/lib/utils';
import { Skeleton } from '@/components/ui/skeleton';
import {
  RefreshCw,
  Clock,
  Sunrise,
  Sun,
  Sunset,
  Moon,
  Loader2,
  Music2,
  AlertCircle,
} from 'lucide-react';
import { toast } from '@/lib/toast';
import { useDiscoveryFeedStore, type FeedItem, type TimeSlot } from '@/lib/stores/discovery-feed';
import { DiscoveryFeedCard } from './DiscoveryFeedCard';

interface DiscoveryFeedProps {
  onPlaySong?: (songId: string) => void;
  onQueueSong?: (songId: string, position: 'next' | 'end') => void;
  className?: string;
}

// Time slot tab configuration
const TIME_TABS: { value: TimeSlot | 'any'; label: string; icon: typeof Sun }[] = [
  { value: 'any', label: 'All', icon: Clock },
  { value: 'morning', label: 'Morning', icon: Sunrise },
  { value: 'afternoon', label: 'Afternoon', icon: Sun },
  { value: 'evening', label: 'Evening', icon: Sunset },
  { value: 'night', label: 'Night', icon: Moon },
];

export const DiscoveryFeed = memo(function DiscoveryFeed({
  onPlaySong,
  onQueueSong,
  className,
}: DiscoveryFeedProps) {
  const {
    // items is destructured via getFilteredItems below
    isLoading,
    error,
    hasMore,
    currentTimeContext,
    currentPattern,
    activeFilter,
    fetchFeed,
    refreshFeed,
    loadMore,
    markClicked,
    markPlayed,
    markSaved,
    provideFeedback,
    dismissItem,
    setActiveFilter,
    getFilteredItems,
  } = useDiscoveryFeedStore();

  const observerRef = useRef<IntersectionObserver | null>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  // Fetch feed on mount
  useEffect(() => {
    fetchFeed();
  }, [fetchFeed]);

  // Set up infinite scroll observer
  useEffect(() => {
    // Don't set up observer if there's an error or no more items
    if (error || !hasMore) {
      return;
    }

    if (observerRef.current) {
      observerRef.current.disconnect();
    }

    observerRef.current = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasMore && !isLoading && !error) {
          loadMore();
        }
      },
      { threshold: 0.1 }
    );

    if (loadMoreRef.current) {
      observerRef.current.observe(loadMoreRef.current);
    }

    return () => {
      if (observerRef.current) {
        observerRef.current.disconnect();
      }
    };
  }, [hasMore, isLoading, error]);

  // Handlers
  const handlePlay = useCallback(
    (item: FeedItem) => {
      markClicked(item.id);
      markPlayed(item.id);
      if (onPlaySong && item.contentId) {
        onPlaySong(item.contentId);
        toast.success(`Now playing: ${item.title}`);
      }
    },
    [markClicked, markPlayed, onPlaySong]
  );

  const handleQueue = useCallback(
    (item: FeedItem, position: 'next' | 'end') => {
      markClicked(item.id);
      if (onQueueSong && item.contentId) {
        onQueueSong(item.contentId, position);
        toast.success(
          position === 'next'
            ? `"${item.title}" will play next`
            : `Added "${item.title}" to queue`
        );
      }
    },
    [markClicked, onQueueSong]
  );

  const handleSave = useCallback(
    (item: FeedItem) => {
      markSaved(item.id);
    },
    [markSaved]
  );

  const handleFeedback = useCallback(
    (item: FeedItem, feedback: 'liked' | 'disliked' | 'not_interested') => {
      provideFeedback(item.id, feedback);
    },
    [provideFeedback]
  );

  const handleDismiss = useCallback(
    (item: FeedItem) => {
      dismissItem(item.id);
    },
    [dismissItem]
  );

  const handleRefresh = useCallback(() => {
    refreshFeed();
    toast.success('Refreshing your discovery feed...');
  }, [refreshFeed]);

  // getFilteredItems uses items internally - we subscribe to items above to trigger re-renders
  const filteredItems = getFilteredItems();

  // Get greeting based on time of day
  const getGreeting = () => {
    if (!currentTimeContext) return 'Discover';
    switch (currentTimeContext.timeSlot) {
      case 'morning':
        return 'Good Morning';
      case 'afternoon':
        return 'Good Afternoon';
      case 'evening':
        return 'Good Evening';
      case 'night':
        return 'Night Vibes';
      default:
        return 'Discover';
    }
  };

  // Get description based on pattern
  const getDescription = () => {
    if (!currentPattern) {
      return 'Personalized music recommendations based on your listening habits';
    }

    const topGenre = currentPattern.topGenres?.[0]?.genre;
    const context = currentPattern.primaryContext;

    if (topGenre && context && context !== 'general') {
      return `${topGenre} music perfect for ${context}`;
    } else if (topGenre) {
      return `Based on your love for ${topGenre}`;
    }

    return 'Personalized music recommendations based on your listening habits';
  };

  const description = getDescription();
  const chooseFilter = (value: TimeSlot | 'any') => {
    if (value === activeFilter) return;
    setActiveFilter(value);
    // Each time slot gets fresh recommendations; the timeout lets the filter (and the cleared
    // items) land before refreshFeed reads them. See docs/features/time-based-discovery-logic.md
    setTimeout(() => {
      refreshFeed();
    }, 0);
  };

  return (
    <div className={cn('space-y-4', className)} data-testid="discovery-feed">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-[22px] font-extrabold leading-7 tracking-[-0.02em]">{getGreeting()}</h2>
          {/* The generic line repeats the page subtitle; only a pattern-specific one shows. */}
          {description !== 'Personalized music recommendations based on your listening habits' && (
            <p className="mt-0.5 truncate text-[13px] text-muted-foreground">{description}</p>
          )}
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={isLoading}
          aria-label="Refresh your feed"
          className="glass-flat inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold disabled:opacity-60 [-webkit-tap-highlight-color:transparent]"
        >
          <RefreshCw className={cn('size-4', isLoading && 'animate-spin')} />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      <div role="tablist" aria-label="Time of day" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] md:mx-0 md:px-0 [&::-webkit-scrollbar]:hidden">
        {TIME_TABS.map((tab) => {
          const Icon = tab.icon;
          const on = activeFilter === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => chooseFilter(tab.value)}
              className={cn(
                'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold transition-colors [-webkit-tap-highlight-color:transparent]',
                on ? 'bg-foreground text-background' : 'glass-flat text-foreground/80',
              )}
            >
              <Icon className="size-4" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="flex items-center gap-3 rounded-2xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm font-medium text-destructive">
          <AlertCircle className="size-5 shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" onClick={handleRefresh} className="shrink-0 text-[13px] font-bold underline underline-offset-4">
            Try again
          </button>
        </div>
      )}

      {isLoading && filteredItems.length === 0 && (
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
      )}

      {!isLoading && filteredItems.length === 0 && !error && (
        <div className="glass-surface flex flex-col items-center rounded-[20px] px-6 py-10 text-center">
          <Music2 className="mb-3 size-10 text-muted-foreground/60" />
          <p className="font-display text-[17px] font-bold">No recommendations yet</p>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground">
            {activeFilter !== 'any'
              ? `Nothing for the ${activeFilter} yet. Try another time of day.`
              : "Keep listening and we'll personalize your feed."}
          </p>
          <button type="button" onClick={handleRefresh} className="glass-flat mt-4 inline-flex h-10 items-center gap-2 rounded-full px-4 text-sm font-semibold">
            <RefreshCw className="size-4" />
            Refresh
          </button>
        </div>
      )}

      {filteredItems.length > 0 && (
        <div className="glass-surface divide-y divide-foreground/[0.07] rounded-[20px] px-3 py-1 md:px-4">
          {filteredItems.map((item) => (
            <DiscoveryFeedCard
              key={item.id}
              item={item}
              onPlay={handlePlay}
              onQueue={handleQueue}
              onSave={handleSave}
              onFeedback={handleFeedback}
              onDismiss={handleDismiss}
            />
          ))}
        </div>
      )}

      {filteredItems.length > 0 && hasMore && !error && <div ref={loadMoreRef} className="h-4" />}

      {isLoading && filteredItems.length > 0 && (
        <div className="flex justify-center py-4">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      )}

      {!hasMore && filteredItems.length > 0 && (
        <p className="py-2 text-center text-[13px] text-muted-foreground">That&apos;s everything for now.</p>
      )}
    </div>
  );
});

export default DiscoveryFeed;
