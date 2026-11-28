/**
 * DiscoveryFeedCard - Individual feed item card component
 *
 * Displays a single recommendation with:
 * - Title and subtitle
 * - Explanation for why it was recommended
 * - Time slot indicator
 * - Action buttons (play, save, feedback)
 */

import { memo, useCallback } from 'react';
import { cn } from '@/lib/utils';
import { GlassCover } from '@/components/glass/rows';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Play,
  Plus,
  ListPlus,
  ThumbsUp,
  ThumbsDown,
  X,
  Clock,
  Sparkles,
  TrendingUp,
  Music,
  Sunrise,
  Sun,
  Sunset,
  Moon,
  MoreHorizontal,
} from 'lucide-react';
import type { FeedItem, TimeSlot, ListeningContext } from '@/lib/stores/discovery-feed';

interface DiscoveryFeedCardProps {
  item: FeedItem;
  onPlay: (item: FeedItem) => void;
  onQueue: (item: FeedItem, position: 'next' | 'end') => void;
  onSave: (item: FeedItem) => void;
  onFeedback: (item: FeedItem, feedback: 'liked' | 'disliked' | 'not_interested') => void;
  onDismiss: (item: FeedItem) => void;
  isPending?: boolean;
}

// Time slot icons and colors
const TIME_SLOT_CONFIG: Record<TimeSlot | 'any', { icon: typeof Sun; color: string; label: string }> = {
  morning: { icon: Sunrise, color: 'text-amber-500', label: 'Morning' },
  afternoon: { icon: Sun, color: 'text-yellow-500', label: 'Afternoon' },
  evening: { icon: Sunset, color: 'text-orange-500', label: 'Evening' },
  night: { icon: Moon, color: 'text-indigo-500', label: 'Night' },
  any: { icon: Clock, color: 'text-muted-foreground', label: 'Any time' },
};

// Recommendation source icons
const SOURCE_CONFIG: Record<FeedItem['recommendationSource'], { icon: typeof Sparkles; label: string }> = {
  time_pattern: { icon: Clock, label: 'Time-based' },
  compound_score: { icon: TrendingUp, label: 'Based on your history' },
  mood_match: { icon: Sparkles, label: 'Mood match' },
  genre_match: { icon: Music, label: 'Genre match' },
  discovery: { icon: Sparkles, label: 'Discovery' },
  trending: { icon: TrendingUp, label: 'Trending' },
  personalized: { icon: Sparkles, label: 'Just for you' },
};

// Context labels
const CONTEXT_LABELS: Record<ListeningContext, string> = {
  workout: 'Workout',
  focus: 'Focus',
  relaxation: 'Relaxation',
  commute: 'Commute',
  social: 'Social',
  general: 'General',
};

export const DiscoveryFeedCard = memo(function DiscoveryFeedCard({
  item,
  onPlay,
  onQueue,
  onSave: _onSave,
  onFeedback,
  onDismiss,
  isPending = false,
}: DiscoveryFeedCardProps) {
  const timeConfig = TIME_SLOT_CONFIG[item.targetTimeSlot];
  const sourceConfig = SOURCE_CONFIG[item.recommendationSource];
  const TimeIcon = timeConfig.icon;
  const SourceIcon = sourceConfig.icon;

  const handlePlay = useCallback(() => {
    onPlay(item);
  }, [item, onPlay]);

  const handleQueueNext = useCallback(() => {
    onQueue(item, 'next');
  }, [item, onQueue]);

  const handleQueueEnd = useCallback(() => {
    onQueue(item, 'end');
  }, [item, onQueue]);

  const handleLike = useCallback(() => {
    onFeedback(item, 'liked');
  }, [item, onFeedback]);

  const handleDislike = useCallback(() => {
    onFeedback(item, 'disliked');
  }, [item, onFeedback]);

  const handleDismiss = useCallback(() => {
    onDismiss(item);
  }, [item, onDismiss]);

  // Don't render dismissed items
  if (item.dismissed) return null;

  const liked = item.feedback === 'liked';
  const disliked = item.feedback === 'disliked';
  const isSong = item.itemType === 'song';

  return (
    <div className="group flex items-center gap-1 py-1" data-testid="discovery-feed-card">
      <button
        type="button"
        onClick={handlePlay}
        className="flex min-h-[64px] min-w-0 flex-1 items-center gap-3 rounded-xl py-1.5 text-left transition-colors active:bg-foreground/5 [-webkit-tap-highlight-color:transparent]"
        aria-label={`Play ${item.title}`}
      >
        {item.imageUrl ? (
          <img src={item.imageUrl} alt="" loading="lazy" className="size-12 shrink-0 rounded-md object-cover" />
        ) : isSong ? (
          <GlassCover albumId={item.contentId} size={48} className="rounded-md" />
        ) : (
          <span className="glass-flat grid size-12 shrink-0 place-items-center rounded-md text-muted-foreground">
            <SourceIcon className="size-5" />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate text-[15px] font-semibold', liked && 'text-success', disliked && 'text-muted-foreground line-through')}>
            {item.title}
          </span>
          <span className="block truncate text-[13px] text-muted-foreground">
            {item.subtitle || sourceConfig.label}
            {item.targetTimeSlot !== 'any' && (
              <span className={cn('ml-1.5 inline-flex items-center gap-0.5 font-semibold', timeConfig.color)}>
                · <TimeIcon className="size-3" /> {timeConfig.label}
              </span>
            )}
          </span>
          {item.explanation && (
            <span className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-primary/85">
              <SourceIcon className="size-3 shrink-0" />
              <span className="truncate">{item.explanation}</span>
              {item.targetContext !== 'general' && <span className="shrink-0 text-muted-foreground">· {CONTEXT_LABELS[item.targetContext]}</span>}
            </span>
          )}
        </span>
      </button>

      <button
        type="button"
        onClick={handleLike}
        disabled={isPending || !!item.feedback}
        aria-label={liked ? 'Liked' : 'Like this'}
        aria-pressed={liked}
        className={cn(
          'grid size-10 shrink-0 place-items-center rounded-full transition-colors disabled:cursor-default [-webkit-tap-highlight-color:transparent]',
          liked ? 'bg-success/15 text-success' : 'text-muted-foreground hover:bg-foreground/10 hover:text-foreground disabled:opacity-40',
        )}
      >
        <ThumbsUp className={cn('size-[18px]', liked && 'fill-current')} />
      </button>
      <button
        type="button"
        onClick={handleDislike}
        disabled={isPending || !!item.feedback}
        aria-label={disliked ? 'Disliked' : 'Dislike this'}
        aria-pressed={disliked}
        className={cn(
          'grid size-10 shrink-0 place-items-center rounded-full transition-colors disabled:cursor-default [-webkit-tap-highlight-color:transparent]',
          disliked ? 'bg-destructive/15 text-destructive' : 'text-muted-foreground hover:bg-foreground/10 hover:text-foreground disabled:opacity-40',
        )}
      >
        <ThumbsDown className={cn('size-[18px]', disliked && 'fill-current')} />
      </button>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label={`More for ${item.title}`} className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
            <MoreHorizontal className="size-5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onClick={handlePlay} className="min-h-[44px]">
            <Play className="mr-2 h-4 w-4" />
            Play now
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handleQueueNext} className="min-h-[44px]">
            <ListPlus className="mr-2 h-4 w-4" />
            Play next
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handleQueueEnd} className="min-h-[44px]">
            <Plus className="mr-2 h-4 w-4" />
            Add to queue
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handleDismiss} className="min-h-[44px]">
            <X className="mr-2 h-4 w-4" />
            Hide this
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
});
