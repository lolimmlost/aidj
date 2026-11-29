/**
 * Discovery Suggestions Panel
 *
 * Displays pending discovery suggestions for user approval.
 * Supports approve, reject, and dismiss actions.
 */

import { useEffect, useState } from 'react';
import {
  useDiscoverySuggestionsStore,
  type DiscoverySuggestion,
} from '@/lib/stores/discovery-suggestions';
import {
  Sparkles,
  Check,
  X,
  Minus,
  RefreshCw,
  Clock,
  TrendingUp,
  Music2,
  ExternalLink,
  Loader2,
  ChevronDown,
  Trash2,
  MoreHorizontal,
  ListChecks,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { CoverArtApproval } from '@/components/ui/cover-art-approval';

// Simple relative time formatter
function formatTimeAgo(dateString: string | null): string {
  if (!dateString) return 'Never';

  const date = new Date(dateString);
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);

  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatTimeUntil(dateString: string | null): string {
  if (!dateString) return 'Not scheduled';

  const date = new Date(dateString);
  const seconds = Math.floor((date.getTime() - Date.now()) / 1000);

  if (seconds < 0) return 'Due now';
  if (seconds < 60) return 'in a moment';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `in ${days}d`;
}

interface SuggestionCardProps {
  suggestion: DiscoverySuggestion;
  onApprove: () => void;
  onReject: () => void;
  onDismiss: () => void;
  selecting: boolean;
  isSelected: boolean;
  onToggleSelect: () => void;
}

const SOURCE = {
  similar_track: { label: 'Similar track', cls: 'text-sky-500' },
  artist_top_track: { label: 'Top track', cls: 'text-primary' },
  genre_based: { label: 'Genre match', cls: 'text-success' },
} as const;

const roundButton =
  // h-/w-, not size-: a button without an h- class gets the 44 px touch min-height (styles.css).
  'grid h-9 w-9 shrink-0 place-items-center rounded-full transition-colors md:h-10 md:w-10 [-webkit-tap-highlight-color:transparent]';

/** One suggestion: cover, song, why, and approve / reject / ⋯ (dismiss, Last.fm). */
function SuggestionCard({ suggestion, onApprove, onReject, onDismiss, selecting, isSelected, onToggleSelect }: SuggestionCardProps) {
  const match = Math.round(suggestion.matchScore * 100);
  const source = SOURCE[suggestion.source] ?? SOURCE.similar_track;

  return (
    <div className={cn('flex items-center gap-2.5 py-2.5 md:gap-3', isSelected && 'rounded-xl bg-primary/10')}>
      {selecting && (
        <button
          type="button"
          role="checkbox"
          aria-checked={isSelected}
          aria-label={`Select ${suggestion.trackName}`}
          onClick={onToggleSelect}
          className={cn(
            'grid h-6 w-6 shrink-0 place-items-center rounded-full border-2 transition-colors',
            isSelected ? 'border-primary bg-primary text-primary-foreground' : 'border-foreground/25',
          )}
        >
          {isSelected && <Check className="size-3.5" strokeWidth={3} />}
        </button>
      )}

      <div className="size-12 shrink-0 overflow-hidden rounded-lg bg-muted md:size-14">
        <CoverArtApproval
          imageUrl={suggestion.imageUrl ?? ''}
          entityId={`artist:${suggestion.artistName}`}
          entityType="artist"
          artist={suggestion.artistName}
          album={suggestion.albumName ?? undefined}
          className="h-full w-full"
        >
          {suggestion.imageUrl ? (
            <img
              src={suggestion.imageUrl}
              alt=""
              className="h-full w-full object-cover"
              onError={(e) => {
                e.currentTarget.style.display = 'none';
                const fallback = e.currentTarget.nextElementSibling as HTMLElement;
                if (fallback) fallback.style.display = 'grid';
              }}
            />
          ) : null}
          <div className="h-full w-full place-items-center" style={{ display: suggestion.imageUrl ? 'none' : 'grid' }}>
            <Music2 className="size-5 text-muted-foreground/50" />
          </div>
        </CoverArtApproval>
      </div>

      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2">
          <span className="truncate text-[15px] font-semibold">{suggestion.trackName}</span>
          <span className="shrink-0 font-mono text-xs font-bold text-primary">{match}%</span>
        </p>
        <p className="truncate text-[13px] text-muted-foreground">
          {suggestion.artistName}
          {suggestion.albumName && <span className="text-muted-foreground/70"> · {suggestion.albumName}</span>}
        </p>
        <p className="truncate text-xs">
          <span className={cn('font-semibold', source.cls)}>{source.label}</span>
          {suggestion.explanation && <span className="text-muted-foreground"> · {suggestion.explanation}</span>}
        </p>
      </div>

      {!selecting && (
        <>
          <button type="button" onClick={onApprove} aria-label={`Approve ${suggestion.trackName}`} className={cn(roundButton, 'bg-success text-white hover:bg-success/90')}>
            <Check className="size-[18px]" strokeWidth={2.6} />
          </button>
          <button type="button" onClick={onReject} aria-label={`Reject ${suggestion.trackName}`} className={cn(roundButton, 'glass-flat text-muted-foreground hover:text-destructive')}>
            <X className="size-[18px]" strokeWidth={2.4} />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={`More for ${suggestion.trackName}`} className="-ml-1 -mr-2 grid h-10 w-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 md:w-10">
                <MoreHorizontal className="size-5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onClick={onDismiss} className="min-h-[44px]">
                <Minus className="mr-2 size-4" />
                Not now (dismiss)
              </DropdownMenuItem>
              {suggestion.lastFmUrl && (
                <DropdownMenuItem asChild className="min-h-[44px]">
                  <a href={suggestion.lastFmUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="mr-2 size-4" />
                    Open on Last.fm
                  </a>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
    </div>
  );
}

interface DiscoverySuggestionsPanelProps {
  showSettings?: boolean;
  onOpenSettings?: () => void;
  compact?: boolean;
}

export function DiscoverySuggestionsPanel({
  // Settings sit beside the list now, so the panel no longer opens them.
  showSettings: _showSettings = true,
  onOpenSettings: _onOpenSettings,
  compact = false,
}: DiscoverySuggestionsPanelProps) {
  const {
    suggestions,
    status,
    isLoading,
    isLoadingMore,
    isTriggering,
    hasMore,
    total,
    fetchSuggestions,
    loadMore,
    fetchStatus,
    approve,
    reject,
    dismiss,
    approveMultiple,
    dismissAll,
    triggerDiscovery,
  } = useDiscoverySuggestionsStore();

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);

  // Fetch data on mount
  useEffect(() => {
    fetchSuggestions();
    fetchStatus();
  }, [fetchSuggestions, fetchStatus]);

  // Toggle selection
  const toggleSelect = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  // Select all
  const selectAll = () => {
    setSelectedIds(new Set(suggestions.map(s => s.id)));
  };

  // Deselect all
  const deselectAll = () => {
    setSelectedIds(new Set());
  };

  // Approve selected
  const approveSelected = async () => {
    if (selectedIds.size === 0) return;
    await approveMultiple(Array.from(selectedIds));
    setSelectedIds(new Set());
    setSelecting(false);
  };

  const stopSelecting = () => {
    setSelecting(false);
    deselectAll();
  };

  const pendingCount = suggestions.length;
  const selectedCount = selectedIds.size;

  if (compact && pendingCount === 0) {
    return null;
  }

  const pill =
    'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold transition-colors disabled:opacity-60 [-webkit-tap-highlight-color:transparent]';

  return (
    <section className="flex flex-col gap-3" aria-label="Suggestions">
      {/* What discovery has been up to, and the button to run it now */}
      <div className="flex flex-wrap items-center gap-2">
        {status && status.pendingCount > 0 && (
          <span className={cn(pill, 'bg-primary/15 text-primary')}>{status.pendingCount} waiting</span>
        )}
        {status && (
          <>
            <span className={cn(pill, 'glass-flat font-medium text-muted-foreground')}>
              <Clock className="size-3.5" />
              Last {formatTimeAgo(status.lastRunAt)}
            </span>
            <span className={cn(pill, 'glass-flat font-medium text-muted-foreground')}>
              <RefreshCw className="size-3.5" />
              Next {formatTimeUntil(status.nextRunAt)}
            </span>
            {status.approvalRate > 0 && (
              <span className={cn(pill, 'glass-flat font-medium text-muted-foreground')}>
                <TrendingUp className="size-3.5" />
                {status.approvalRate}% kept
              </span>
            )}
          </>
        )}
        <button
          type="button"
          onClick={() => triggerDiscovery()}
          disabled={isTriggering}
          className={cn(pill, 'ml-auto bg-primary text-primary-foreground')}
        >
          {isTriggering ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
          {isTriggering ? 'Looking…' : 'Find more'}
        </button>
      </div>

      {/* Bulk: select, approve several, or clear the lot */}
      {pendingCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {selecting ? (
            <>
              <button type="button" onClick={selectedCount === pendingCount ? deselectAll : selectAll} className={cn(pill, 'glass-flat')}>
                {selectedCount === pendingCount ? 'None' : 'All'}
              </button>
              <button
                type="button"
                onClick={approveSelected}
                disabled={selectedCount === 0}
                className={cn(pill, 'bg-success text-white')}
              >
                <Check className="size-4" />
                Approve {selectedCount || ''}
              </button>
              <button type="button" onClick={stopSelecting} className={cn(pill, 'ml-auto text-muted-foreground')}>
                Done
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={() => setSelecting(true)} className={cn(pill, 'glass-flat')}>
                <ListChecks className="size-4" />
                Select
              </button>
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Dismiss all ${pendingCount} waiting suggestions?`)) dismissAll();
                }}
                className={cn(pill, 'ml-auto text-muted-foreground hover:text-destructive')}
              >
                <Trash2 className="size-4" />
                Clear all
              </button>
            </>
          )}
        </div>
      )}

      {isLoading && (
        <div className="glass-surface grid place-items-center rounded-[20px] py-10">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      )}

      {!isLoading && pendingCount === 0 && (
        <div className="glass-surface flex flex-col items-center rounded-[20px] px-6 py-10 text-center">
          <Sparkles className="mb-3 size-10 text-muted-foreground/50" />
          <p className="font-display text-[17px] font-bold">Nothing waiting</p>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground">
            Discovery runs on its own; press Find more to look now.
          </p>
        </div>
      )}

      {!isLoading && pendingCount > 0 && (
        <div className="glass-surface divide-y divide-foreground/[0.07] rounded-[20px] px-3 md:px-4">
          {suggestions.map((suggestion) => (
            <SuggestionCard
              key={suggestion.id}
              suggestion={suggestion}
              onApprove={() => approve(suggestion.id)}
              onReject={() => reject(suggestion.id)}
              onDismiss={() => dismiss(suggestion.id)}
              selecting={selecting}
              isSelected={selectedIds.has(suggestion.id)}
              onToggleSelect={() => toggleSelect(suggestion.id)}
            />
          ))}
        </div>
      )}

      {!isLoading && hasMore && (
        <button type="button" onClick={loadMore} disabled={isLoadingMore} className={cn(pill, 'glass-flat mx-auto h-11 px-5 text-sm')}>
          {isLoadingMore ? <Loader2 className="size-4 animate-spin" /> : <ChevronDown className="size-4" />}
          {isLoadingMore ? 'Loading…' : `Show more (${total - suggestions.length})`}
        </button>
      )}
    </section>
  );
}
