import { useAudioStore } from '@/lib/stores/audio';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { X, Music, Trash2, GripVertical, Plus, RotateCcw, ThumbsUp, ThumbsDown, Shuffle, SkipForward, Sparkles, Radio, Download, Loader2 } from 'lucide-react';
import { useState, useEffect, useCallback, useMemo, memo, useRef } from 'react';
import { CreatePlaylistDialog } from '@/components/playlists/CreatePlaylistDialog';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import { useSongFeedback } from '@/hooks/useSongFeedback';
import { queryKeys } from '@/lib/query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { formatArtistTitle } from '@/lib/utils/song-artist-title';
import { useGlassUi } from '@/lib/hooks/useGlassUi';
import { GlassQueueSheet } from '@/components/glass/GlassQueueSheet';

import { useIsPhone } from '@/lib/hooks/useIsPhone';
import { cn } from '@/lib/utils';

interface SortableQueueItemProps {
  song: { id: string; title?: string; name?: string; artist?: string };
  index: number;
  actualIndex: number;
  onRemove: (index: number) => void;
  onPlay: (index: number) => void;
  isAIQueued?: boolean;
  isAutoplayQueued?: boolean;
  currentFeedback?: 'thumbs_up' | 'thumbs_down' | null;
  onFeedback?: (songId: string, songTitle: string, artist: string, type: 'thumbs_up' | 'thumbs_down') => void;
  onSkipAutoplay?: (songId: string) => void;
  /** Unique sortable ID for drag-and-drop (handles duplicate songs) */
  sortableId?: string;
  /** Reason string for AI DJ recommendations (shown in tooltip) */
  aiDJReason?: string;
}

const SortableQueueItem = memo(function SortableQueueItem({ song, index, actualIndex, onRemove, onPlay, isAIQueued, isAutoplayQueued, currentFeedback, onFeedback, onSkipAutoplay, sortableId, aiDJReason }: SortableQueueItemProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: sortableId || song.id });

  const isLiked = currentFeedback === 'thumbs_up';
  const isDisliked = currentFeedback === 'thumbs_down';
  const isAutoQueued = isAIQueued || isAutoplayQueued;

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  const songTitle = song.title || song.name || 'Unknown';
  const songArtist = song.artist || 'Unknown Artist';

  // Determine styling based on queue source
  const getItemStyle = () => {
    if (isAutoplayQueued) {
      return 'bg-gradient-to-r from-(--aidj-cyan)/10 to-transparent border border-(--aidj-cyan)/25 shadow-sm';
    }
    if (isAIQueued) {
      return 'bg-gradient-to-r from-(--aidj-violet)/10 to-transparent border border-(--aidj-violet)/25 shadow-sm';
    }
    return 'bg-gradient-to-r from-background to-muted/20 hover:from-muted/10 hover:to-muted/30 border border-border/30 hover:border-border/50 shadow-sm';
  };

  const getLabel = () => {
    if (isAutoplayQueued) return ', added by Autoplay';
    if (isAIQueued) return ', added by AI DJ';
    return '';
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`group flex items-center gap-1.5 sm:gap-2 p-2 sm:p-3 min-h-[48px] rounded-lg transition-all duration-200 hover:scale-[1.02] overflow-hidden ${getItemStyle()}`}
      role="listitem"
      aria-label={`${songTitle} by ${songArtist}${getLabel()}`}
    >
      <button
        type="button"
        className="text-muted-foreground/70 hover:text-foreground cursor-grab active:cursor-grabbing mt-0.5 flex-shrink-0 touch-none hover:scale-110 transition-transform"
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
      </button>
      {/* Index number - smaller on mobile */}
      <div className="flex-shrink-0 w-5 h-5 sm:w-6 sm:h-6 rounded-full bg-gradient-to-br from-primary/20 to-primary/10 flex items-center justify-center mt-0.5">
        <span className="text-[10px] sm:text-xs font-bold text-primary/80">
          {index + 1}
        </span>
      </div>
      <div
        className="min-w-0 flex-1 cursor-pointer overflow-hidden"
        onClick={() => onPlay(actualIndex)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onPlay(actualIndex);
          }
        }}
      >
        <div className="flex items-center gap-1">
          <p className="font-semibold text-xs sm:text-sm truncate">{songTitle}</p>
          {isAutoplayQueued && (
            <span className="text-[10px] sm:text-xs text-(--aidj-cyan) flex-shrink-0" title="Added by Autoplay">🎶</span>
          )}
          {isAIQueued && !isAutoplayQueued && (
            <span className="flex-shrink-0" title={aiDJReason || 'AI DJ recommendation'}>
              <Sparkles className="h-3 w-3 sm:h-4 sm:w-4 text-(--aidj-violet)" />
            </span>
          )}
        </div>
        <p className="text-[10px] sm:text-xs text-muted-foreground/80 truncate mt-0.5">{songArtist}</p>
      </div>

      {/* Feedback buttons for auto-queued songs (AI DJ or Autoplay) - touch-friendly sizing */}
      {isAutoQueued && onFeedback && (
        <div className="flex items-center gap-0.5 flex-shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              if (!isLiked) onFeedback(song.id, songTitle, songArtist, 'thumbs_up');
            }}
            className={`h-8 w-8 min-h-[32px] min-w-[32px] p-0 rounded-full transition-all ${
              isLiked
                ? 'text-success bg-success/20 hover:bg-success/30'
                : 'hover:bg-success/10 hover:text-success'
            }`}
            aria-label={isLiked ? 'Marked as a good pick' : 'Good pick — like this suggestion'}
            aria-pressed={isLiked}
            title={isLiked ? 'Marked as a good pick' : 'Good pick'}
          >
            <ThumbsUp className={`h-3.5 w-3.5 transition-all ${isLiked ? 'fill-current scale-110' : ''}`} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={(e) => {
              e.stopPropagation();
              if (!isDisliked) onFeedback(song.id, songTitle, songArtist, 'thumbs_down');
            }}
            className={`h-8 w-8 min-h-[32px] min-w-[32px] p-0 rounded-full transition-all ${
              isDisliked
                ? 'text-destructive bg-destructive/20 hover:bg-destructive/30'
                : 'hover:bg-destructive/10 hover:text-destructive'
            }`}
            aria-label={isDisliked ? 'Marked as a bad suggestion' : 'Bad suggestion — don\'t recommend like this'}
            aria-pressed={isDisliked}
            title={isDisliked ? 'Marked as a bad suggestion' : 'Bad suggestion'}
          >
            <ThumbsDown className={`h-3.5 w-3.5 transition-all ${isDisliked ? 'fill-current scale-110' : ''}`} />
          </Button>
          {/* Skip button for autoplay-queued songs */}
          {isAutoplayQueued && onSkipAutoplay && (
            <Button
              variant="ghost"
              size="sm"
              onClick={(e) => {
                e.stopPropagation();
                onSkipAutoplay(song.id);
              }}
              className="h-8 w-8 min-h-[32px] min-w-[32px] p-0 rounded-full transition-all hover:bg-warning/10 hover:text-warning"
              aria-label="Skip this autoplay recommendation"
              title="Skip and remove"
            >
              <SkipForward className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      )}

      {/* Remove button - always visible on mobile, hover on desktop */}
      <Button
        variant="ghost"
        size="sm"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(actualIndex);
        }}
        className="h-8 w-8 min-h-[32px] min-w-[32px] p-0 sm:opacity-0 sm:group-hover:opacity-100 transition-all duration-200 flex-shrink-0 hover:bg-destructive/10 hover:text-destructive hover:scale-110 rounded-full"
        aria-label={`Remove ${songTitle} from queue`}
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
});

interface VirtualizedQueueListProps {
  upcomingQueue: { id: string; title?: string; name?: string; artist?: string }[];
  currentSongIndex: number;
  aiQueuedSongIds: Set<string>;
  sensors: ReturnType<typeof useSensors>;
  onDragEnd: (event: DragEndEvent) => void;
  onRemove: (index: number) => void;
  onPlay: (index: number) => void;
  getFeedbackForSong: (songId: string) => 'thumbs_up' | 'thumbs_down' | null;
  onFeedback: (songId: string, songTitle: string, artist: string, type: 'thumbs_up' | 'thumbs_down') => void;
}

const _VirtualizedQueueList = memo(function VirtualizedQueueList({
  upcomingQueue,
  currentSongIndex,
  aiQueuedSongIds,
  sensors,
  onDragEnd,
  onRemove,
  onPlay,
  getFeedbackForSong,
  onFeedback,
}: VirtualizedQueueListProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [, forceUpdate] = useState(0);

  // Force re-render after mount to ensure virtualizer has the scroll element
  useEffect(() => {
    // Small delay to ensure DOM is ready
    const timer = setTimeout(() => {
      forceUpdate(n => n + 1);
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  const virtualizer = useVirtualizer({
    count: upcomingQueue.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64, // Height of each queue item
    overscan: 5,
    getItemKey: (index) => upcomingQueue[index]?.id ?? index,
  });

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={onDragEnd}
    >
      <SortableContext
        items={upcomingQueue.map(s => s.id)}
        strategy={verticalListSortingStrategy}
      >
        <div
          ref={parentRef}
          className="h-[25vh] md:h-[40vh] overflow-y-auto overflow-x-hidden pr-1 md:pr-2"
        >
          <div
            style={{
              height: virtualizer.getTotalSize(),
              width: '100%',
              position: 'relative',
            }}
          >
            {virtualItems.map((virtualRow) => {
              const song = upcomingQueue[virtualRow.index];
              // If nothing playing (currentSongIndex === -1), actualIndex is just the index
              const actualIndex = currentSongIndex === -1 ? virtualRow.index : currentSongIndex + 1 + virtualRow.index;
              const isAIQueued = aiQueuedSongIds.has(song.id);
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                    paddingBottom: 8,
                  }}
                >
                  <SortableQueueItem
                    song={song}
                    index={virtualRow.index}
                    actualIndex={actualIndex}
                    onRemove={onRemove}
                    onPlay={onPlay}
                    isAIQueued={isAIQueued}
                    currentFeedback={isAIQueued ? getFeedbackForSong(song.id) : null}
                    onFeedback={onFeedback}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </SortableContext>
    </DndContext>
  );
});

export function QueuePanel() {
  const {
    playlist,
    currentSongIndex,
    getUpcomingQueue,
    removeFromQueue,
    clearQueue,
    undoClearQueue,
    reorderQueue,
    playSong,
    setIsPlaying,
    aiQueuedSongIds,
    aiDJEnabled,
    aiDJIsLoading,
    aiDJLastQueueTime,
    lastClearedQueue,
    isShuffled,
    toggleShuffle,
    // Autoplay state
    autoplayEnabled,
    autoplayIsLoading,
    autoplayQueuedSongIds,
    autoplayLastQueueTime,
    skipAutoplayedSong,
    nudgeMoreLikeThis,
    aiDJRecommendationReasons,
  } = useAudioStore();
  const queuePanelOpen = useAudioStore(s => s.queuePanelOpen);
  const glass = useGlassUi();
  const phone = useIsPhone();
  const toggleQueuePanel = useAudioStore(s => s.toggleQueuePanel);
  const isRadioSession = useAudioStore(s => s.isRadioSession);
  const userQueuedSongIds = useAudioStore(s => s.userQueuedSongIds);
  const saveRadioAsPlaylist = useAudioStore(s => s.saveRadioAsPlaylist);
  const radioDiscoveryArtists = useAudioStore(s => s.radioDiscoveryArtists);
  const isOpen = queuePanelOpen;
  const setIsOpen = useCallback((open: boolean) => {
    if (open !== queuePanelOpen) toggleQueuePanel();
  }, [queuePanelOpen, toggleQueuePanel]);
  const [timeSinceLastQueue, setTimeSinceLastQueue] = useState(0);
  const [createPlaylistOpen, setCreatePlaylistOpen] = useState(false);
  const [saveRadioDialogOpen, setSaveRadioDialogOpen] = useState(false);
  const radioDefaultName = useMemo(
    () => `Radio — ${new Date().toLocaleDateString()}`,
    [saveRadioDialogOpen],
  );
  const [undoTimeRemaining, setUndoTimeRemaining] = useState<number | null>(null);
  const queryClient = useQueryClient();

  // Track local optimistic feedback state (songId -> feedbackType)
  const [localFeedback, setLocalFeedback] = useState<Record<string, 'thumbs_up' | 'thumbs_down'>>({});

  // Get song IDs for auto-queued songs (AI DJ + Autoplay) to fetch their feedback
  const autoQueuedSongIdArray = useMemo(() => {
    const combined = new Set([...Array.from(aiQueuedSongIds), ...Array.from(autoplayQueuedSongIds)]);
    return Array.from(combined);
  }, [aiQueuedSongIds, autoplayQueuedSongIds]);

  // Fetch existing feedback for auto-queued songs
  const { data: feedbackData } = useSongFeedback(autoQueuedSongIdArray);

  // Get feedback for a song (local optimistic state takes priority)
  const getFeedbackForSong = useCallback((songId: string): 'thumbs_up' | 'thumbs_down' | null => {
    // Local optimistic state first
    if (localFeedback[songId]) {
      return localFeedback[songId];
    }
    // Then server state
    return feedbackData?.feedback?.[songId] || null;
  }, [localFeedback, feedbackData]);

  // Handle feedback on auto-queued songs (AI DJ or Autoplay)
  const handleAutoQueueFeedback = useCallback(async (
    songId: string,
    songTitle: string,
    artist: string,
    feedbackType: 'thumbs_up' | 'thumbs_down'
  ) => {
    // Optimistic update - show filled state immediately
    setLocalFeedback(prev => ({ ...prev, [songId]: feedbackType }));

    // Determine source based on which queue the song came from
    const isFromAutoplay = autoplayQueuedSongIds.has(songId);
    const source = isFromAutoplay ? 'autoplay' : 'ai_dj';

    try {
      const response = await fetch('/api/recommendations/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          songId,
          songArtistTitle: formatArtistTitle(artist, songTitle),
          feedbackType,
          source, // Track that this came from AI DJ queue or Autoplay
        }),
      });

      // Handle 409 Conflict (duplicate feedback) gracefully
      if (response.status === 409) {
        console.log('✓ Feedback already exists for this song');
        // Keep the optimistic state - feedback was already there
        toast.success(
          feedbackType === 'thumbs_up'
            ? `Already marked "${songTitle}" as a good pick`
            : `Already marked "${songTitle}" as a bad suggestion`,
          { duration: 2000 }
        );
        // Invalidate to sync with server state
        queryClient.invalidateQueries({ queryKey: queryKeys.feedback.all() });
        return;
      }

      if (!response.ok) {
        // Revert optimistic update on error
        setLocalFeedback(prev => {
          const next = { ...prev };
          delete next[songId];
          return next;
        });
        throw new Error('Failed to submit feedback');
      }

      // Invalidate feedback queries to refetch updated state
      queryClient.invalidateQueries({ queryKey: queryKeys.feedback.all() });

      toast.success(
        feedbackType === 'thumbs_up'
          ? `Good pick — "${songTitle}". AI will lean into this.`
          : `Bad suggestion — won't recommend "${songTitle}" again.`,
        { duration: 2400 }
      );
    } catch (error) {
      console.error('Failed to submit feedback:', error);
      toast.error('Failed to save feedback');
    }
  }, [queryClient, autoplayQueuedSongIds]);
  
  // Update time since last queue periodically
  useEffect(() => {
    const updateTime = () => {
      setTimeSinceLastQueue(Date.now() - aiDJLastQueueTime);
    };

    updateTime(); // Initial update
    const interval = setInterval(updateTime, 60000); // Update every minute

    return () => clearInterval(interval);
  }, [aiDJLastQueueTime]);

  // Track undo clear queue timer - updates every second for accurate countdown
  useEffect(() => {
    if (!lastClearedQueue) {
      setUndoTimeRemaining(null);
      return;
    }

    const updateUndoTime = () => {
      const elapsed = Date.now() - lastClearedQueue.timestamp;
      const remaining = 300000 - elapsed; // 5 minutes = 300000ms

      if (remaining <= 0) {
        setUndoTimeRemaining(null);
      } else {
        setUndoTimeRemaining(remaining);
      }
    };

    updateUndoTime(); // Initial update
    const interval = setInterval(updateUndoTime, 1000); // Update every second for accurate countdown

    return () => clearInterval(interval);
  }, [lastClearedQueue]);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(TouchSensor, {
      activationConstraint: {
        delay: 200,
        tolerance: 5,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const currentSong = currentSongIndex >= 0 && currentSongIndex < playlist.length
    ? playlist[currentSongIndex]
    : null;

  // Songs before the current one this session (the glass sheet shows them above Next up)
  const playedQueue = useMemo(() => (currentSongIndex > 0 ? playlist.slice(0, currentSongIndex) : []), [playlist, currentSongIndex]);

  // Compute upcoming queue - memoized to avoid unnecessary recalculations
  const upcomingQueue = useMemo(() => {
    return getUpcomingQueue();
  }, [playlist, currentSongIndex]);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;

    if (!over || active.id === over.id) {
      return;
    }

    // Sortable IDs are "${song.id}-${index}" — extract the index suffix
    const oldIndex = upcomingQueue.findIndex((song, i) => `${song.id}-${i}` === active.id);
    const newIndex = upcomingQueue.findIndex((song, i) => `${song.id}-${i}` === over.id);

    if (oldIndex !== -1 && newIndex !== -1) {
      // Convert to actual playlist indices (offset by currentSongIndex + 1)
      const actualOldIndex = currentSongIndex + 1 + oldIndex;
      const actualNewIndex = currentSongIndex + 1 + newIndex;
      reorderQueue(actualOldIndex, actualNewIndex);
    }
  };

  const handlePlaySong = (playlistIndex: number) => {
    if (playlistIndex >= 0 && playlistIndex < playlist.length) {
      const song = playlist[playlistIndex];
      playSong(song.id, playlist);
      setIsPlaying(true);
    }
  };

  const handleCreatePlaylistFromQueue = async (playlistData: { name: string; description?: string }) => {
    try {
      // Get all songs from the queue (current song + upcoming queue)
      const queueSongs = currentSong 
        ? [currentSong, ...upcomingQueue]
        : upcomingQueue;

      if (queueSongs.length === 0) {
        toast.error('Cannot create playlist from empty queue');
        return;
      }

      // Create the playlist
      const createResponse = await fetch('/api/playlists/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(playlistData),
      });

      if (!createResponse.ok) {
        const error = await createResponse.json();
        throw new Error(error.message || error.error || 'Failed to create playlist');
      }

      const { data: newPlaylist } = await createResponse.json();

      // Add all songs to the playlist
      const addSongsResponse = await fetch(`/api/playlists/${newPlaylist.id}/songs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songs: queueSongs.map(song => ({
            songId: song.id,
            artistName: song.artist || 'Unknown Artist',
            songTitle: song.title || song.name || 'Unknown',
          })),
        }),
      });

      if (!addSongsResponse.ok) {
        const error = await addSongsResponse.json();
        throw new Error(error.message || error.error || 'Failed to add songs to playlist');
      }

      // Invalidate playlists cache to refresh the list
      queryClient.invalidateQueries({ queryKey: ['playlists'] });

      toast.success(`Created playlist "${playlistData.name}" with ${queueSongs.length} songs`);
      setCreatePlaylistOpen(false);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Failed to create playlist from queue';
      toast.error('Failed to create playlist', {
        description: errorMessage,
      });
    }
  };

  const [downloadingArtist, setDownloadingArtist] = useState<string | null>(null);
  const handleDiscoveryDownload = useCallback(async (artistName: string) => {
    setDownloadingArtist(artistName);
    try {
      const res = await fetch('/api/lidarr/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: artistName }),
        credentials: 'include',
      });
      const data = await res.json();
      if (res.ok && data?.artists?.length > 0) {
        const artist = data.artists[0];
        if (!artist.inLibrary) {
          const addRes = await fetch('/api/lidarr/add', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ song: `${artistName} - Top Songs` }),
            credentials: 'include',
          });
          if (addRes.ok) {
            toast.success(`Added ${artistName} to Lidarr`, { description: 'Monitoring for downloads' });
            return;
          }
        } else {
          toast.info(`${artistName} is already in your library`);
          return;
        }
      }
      window.location.href = `/downloads?search=${encodeURIComponent(artistName)}`;
    } catch {
      window.location.href = `/downloads?search=${encodeURIComponent(artistName)}`;
    } finally {
      setDownloadingArtist(null);
    }
  }, []);

  // Glass UI on phones: the same queue as a bottom sheet (GlassQueueSheet), open or
  // closed (it also hosts the save dialogs, which open after the sheet closes)
  if (glass && phone) {
    return (
      <>
        <GlassQueueSheet
          open={isOpen}
          onOpenChange={setIsOpen}
          currentSong={currentSong}
          played={playedQueue}
          upcoming={upcomingQueue}
          currentSongIndex={currentSongIndex}
          sensors={sensors}
          onDragEnd={handleDragEnd}
          onPlay={handlePlaySong}
          onRemove={removeFromQueue}
          aiIds={aiQueuedSongIds}
          autoplayIds={autoplayQueuedSongIds}
          userIds={userQueuedSongIds}
          radio={isRadioSession}
          reasons={aiDJRecommendationReasons}
          getFeedback={getFeedbackForSong}
          onFeedback={handleAutoQueueFeedback}
          onSkipAutoplay={skipAutoplayedSong}
          onClear={clearQueue}
          undoRemainingMs={undoTimeRemaining}
          onUndoClear={undoClearQueue}
          isShuffled={isShuffled}
          onToggleShuffle={toggleShuffle}
          onMoreLikeThis={() => {
            nudgeMoreLikeThis();
            if (currentSong) toast.success(`Finding more songs like "${currentSong.title || currentSong.name}"...`);
          }}
          onSave={() => {
            setIsOpen(false);
            setCreatePlaylistOpen(true);
          }}
          onSaveRadio={isRadioSession && (currentSong || upcomingQueue.length > 0) ? () => {
            setIsOpen(false);
            setSaveRadioDialogOpen(true);
          } : undefined}
        />
        <CreatePlaylistDialog open={createPlaylistOpen} onOpenChange={setCreatePlaylistOpen} onSubmit={handleCreatePlaylistFromQueue} />
        <CreatePlaylistDialog
          open={saveRadioDialogOpen}
          onOpenChange={setSaveRadioDialogOpen}
          defaultName={radioDefaultName}
          title="Save Radio as Playlist"
          description="Snapshot the current radio queue as a new playlist in your library."
          submitLabel="Save"
          onSubmit={(data) => {
            void saveRadioAsPlaylist(data.name.trim());
          }}
        />
      </>
    );
  }

  if (!isOpen) {
    // Collapsed state - show count badge
    // Positioned above player bar with safe margins
    // Touch target: 56x56px (h-14 w-14) exceeds 44px minimum
    // Landscape mode: slightly lower to accommodate reduced player height
    // Below md: clear the ~6rem mobile player, which sits on the tab bar
    return (
      <div
        className={cn(
          "fixed bottom-[calc(6.75rem+var(--mobile-tabbar-offset,0px))] right-2 md:right-4 z-50 md:bottom-[calc(5rem+1rem)] landscape:max-md:bottom-[calc(3.5rem+0.5rem+var(--mobile-tabbar-offset,0px))]",
          // glass UI: the queue button is in the mini player on phones
          glass && "max-md:hidden",
        )}
        style={{ viewTransitionName: 'queue-fab' }}
      >
        <Button
          onClick={() => setIsOpen(true)}
          variant="outline"
          className="rounded-full h-12 w-12 md:h-14 md:w-14 p-0 shadow-2xl bg-gradient-to-br from-background via-background to-primary/5 border-2 border-primary/20 hover:border-primary/40 backdrop-blur-xl transition-all duration-300 hover:scale-110 hover:shadow-primary/30 group relative touch-target"
          title="Show queue"
          aria-label={`Show queue${upcomingQueue.length > 0 ? ` - ${upcomingQueue.length} songs` : ''}`}
        >
          <div className="absolute inset-0 bg-gradient-to-r from-primary/5 via-(--aidj-violet)/5 to-(--aidj-magenta)/5 opacity-0 group-hover:opacity-100 transition-opacity duration-300 rounded-full" />
          <Music className="h-5 w-5 md:h-6 md:w-6 text-primary group-hover:scale-110 transition-transform relative z-10" />
        </Button>
        {upcomingQueue.length > 0 && (
          <span
            className="absolute -top-0.5 -right-0.5 md:-top-1 md:-right-1 bg-gradient-to-br from-primary via-(--aidj-violet) to-(--aidj-magenta) text-primary-foreground rounded-full h-5 w-5 md:h-6 md:w-6 text-[10px] md:text-xs font-bold flex items-center justify-center shadow-lg shadow-primary/40 ring-2 ring-background animate-in zoom-in duration-300 z-20"
            aria-hidden="true"
          >
            {upcomingQueue.length > 99 ? '99+' : upcomingQueue.length}
          </span>
        )}
        {/* Pulse animation when AI DJ adds new songs */}
        {aiQueuedSongIds.size > 0 && aiDJLastQueueTime > Date.now() - 5000 && (
          <span className="absolute inset-0 rounded-full bg-(--aidj-violet)/30 animate-ping pointer-events-none" />
        )}
      </div>
    );
  }

  // Mobile height is bounded by both edges (#304): the bottom anchor (player +
  // tab bar) and the top (status bar + mobile top bar, 3rem + 0.5rem gap), using
  // dvh because iOS standalone's 100vh doesn't match the layout viewport. The
  // list then flexes to fill what's left, so the header/close button can never
  // be pushed under the status bar.
  return (
    <div
      className="fixed z-50 bottom-[calc(4rem+var(--mobile-tabbar-offset,0px))] left-0 right-0 sm:left-auto sm:w-80 sm:right-2 sm:bottom-[calc(4rem+1rem+var(--mobile-tabbar-offset,0px))] md:w-96 md:right-4 md:bottom-[calc(5rem+1rem)] landscape:max-md:bottom-[calc(3.5rem+0.5rem+var(--mobile-tabbar-offset,0px))] landscape:max-md:w-[min(45vw,20rem)] animate-in slide-in-from-bottom sm:slide-in-from-right duration-300"
      role="dialog"
      aria-label="Playback queue"
      aria-modal="false"
    >
      <Card className="shadow-2xl border-2 border-primary/10 bg-gradient-to-br from-background via-background to-primary/5 backdrop-blur-xl overflow-hidden max-h-[calc(100dvh-4rem-var(--mobile-tabbar-offset,0px)-env(safe-area-inset-top)-3.5rem)] sm:max-h-[60vh] md:max-h-[calc(100vh-8rem)] landscape:max-md:max-h-[calc(100dvh-4rem-var(--mobile-tabbar-offset,0px)-env(safe-area-inset-top)-1rem)] flex flex-col rounded-b-none sm:rounded-b-xl">
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-primary via-(--aidj-violet) to-(--aidj-magenta)" />
        <CardHeader className="pb-2 md:pb-3 px-3 md:px-6 pt-3 md:pt-6 bg-gradient-to-br from-primary/5 to-transparent">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="p-1.5 md:p-2 bg-gradient-to-br from-primary/20 to-(--aidj-violet)/20 rounded-lg">
                <Music className="h-3.5 w-3.5 md:h-4 md:w-4 text-primary" />
              </div>
              <div>
                <CardTitle className="text-base md:text-lg font-bold bg-gradient-to-r from-foreground to-foreground/70 bg-clip-text">
                  Queue
                </CardTitle>
                <CardDescription className="text-[10px] md:text-xs">
                  {upcomingQueue.length} {upcomingQueue.length === 1 ? 'song' : 'songs'} up next
                </CardDescription>
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setIsOpen(false)}
              className="h-10 w-10 min-h-[44px] min-w-[44px] p-0 rounded-full hover:bg-destructive/10 hover:text-destructive transition-all duration-200 hover:scale-110 touch-target"
              aria-label="Close queue panel"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          {/* AI DJ Status */}
          {aiDJEnabled && (
            <div className="mt-3 pt-3 border-t border-border/50">
              {aiDJIsLoading ? (
                <div className="flex items-center gap-2 text-xs font-medium text-warning bg-gradient-to-r from-warning/10 to-transparent px-3 py-2 rounded-lg border border-warning/25 shadow-sm">
                  <div className="p-1 bg-warning/15 rounded animate-pulse">
                    <span className="block h-3 w-3 animate-spin">⏳</span>
                  </div>
                  <span>AI DJ generating recommendations...</span>
                </div>
              ) : aiQueuedSongIds.size > 0 ? (
                <div className="flex items-center gap-2 text-xs font-medium text-(--aidj-violet) bg-gradient-to-r from-(--aidj-violet)/10 to-transparent px-3 py-2 rounded-lg border border-(--aidj-violet)/25 shadow-sm">
                  <div className="p-1 bg-(--aidj-violet)/15 rounded">
                    <span className="block h-3 w-3">✨</span>
                  </div>
                  <span>
                    {aiQueuedSongIds.size} AI-powered {aiQueuedSongIds.size === 1 ? 'track' : 'tracks'}
                    {aiDJLastQueueTime > 0 && (
                      <> • {Math.floor(timeSinceLastQueue / 60000)}m ago</>
                    )}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-2 text-xs font-medium text-success bg-gradient-to-r from-success/10 to-transparent px-3 py-2 rounded-lg border border-success/25 shadow-sm">
                  <div className="p-1 bg-success/15 rounded animate-pulse">
                    <span className="block h-3 w-3">✨</span>
                  </div>
                  <span>AI DJ actively monitoring your queue</span>
                </div>
              )}
            </div>
          )}

          {/* Autoplay Status */}
          {autoplayEnabled && (
            <div className="mt-3 pt-3 border-t border-border/50">
              {autoplayIsLoading ? (
                <div className="flex items-center gap-2 text-xs font-medium text-warning bg-gradient-to-r from-warning/10 to-transparent px-3 py-2 rounded-lg border border-warning/25 shadow-sm">
                  <div className="p-1 bg-warning/15 rounded animate-pulse">
                    <span className="block h-3 w-3 animate-spin">⏳</span>
                  </div>
                  <span>Autoplay finding recommendations...</span>
                </div>
              ) : autoplayQueuedSongIds.size > 0 ? (
                <div className="flex items-center gap-2 text-xs font-medium text-(--aidj-cyan) bg-gradient-to-r from-(--aidj-cyan)/10 to-transparent px-3 py-2 rounded-lg border border-(--aidj-cyan)/25 shadow-sm">
                  <div className="p-1 bg-(--aidj-cyan)/15 rounded">
                    <span className="block h-3 w-3">🎶</span>
                  </div>
                  <span>
                    {autoplayQueuedSongIds.size} autoplay {autoplayQueuedSongIds.size === 1 ? 'track' : 'tracks'}
                    {autoplayLastQueueTime > 0 && (
                      <> • {Math.floor((Date.now() - autoplayLastQueueTime) / 60000)}m ago</>
                    )}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-2 text-xs font-medium text-(--aidj-cyan) bg-gradient-to-r from-(--aidj-cyan)/10 to-transparent px-3 py-2 rounded-lg border border-(--aidj-cyan)/25 shadow-sm">
                  <div className="p-1 bg-(--aidj-cyan)/15 rounded">
                    <span className="block h-3 w-3">🎶</span>
                  </div>
                  <span>Autoplay ready for when playlist ends</span>
                </div>
              )}
            </div>
          )}
        </CardHeader>
        <CardContent className="pb-2 md:pb-3 px-3 md:px-6 flex-1 overflow-hidden flex flex-col min-h-0">
          {currentSong && (
            <div
              className="mb-2 md:mb-3 pb-2 md:pb-3 border-b border-border/50 -mx-3 md:-mx-4 px-3 md:px-4 py-2 md:py-3"
              style={{ background: 'linear-gradient(to right, oklch(from var(--aidj-magenta) l c h / 0.06), transparent)' }}
            >
              {/* DS rule: magenta is the "now playing" accent. */}
              <p className="eyebrow text-[10px] md:text-xs mb-1.5 md:mb-2" style={{ color: 'var(--aidj-magenta)' }}>Now Playing</p>
              <div className="flex items-center gap-2 md:gap-3">
                <div
                  className="p-1.5 md:p-2 rounded-lg shadow-sm animate-pulse"
                  style={{ background: 'oklch(from var(--aidj-magenta) l c h / 0.15)' }}
                >
                  <Music className="h-3.5 w-3.5 md:h-4 md:w-4" style={{ color: 'var(--aidj-magenta)' }} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="font-display font-semibold text-xs md:text-sm truncate">{currentSong.title}</p>
                  <p className="text-[10px] md:text-xs text-muted-foreground/80 truncate">{currentSong.artist}</p>
                </div>
              </div>
            </div>
          )}

          {upcomingQueue.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground/70 bg-gradient-to-br from-muted/20 to-transparent rounded-lg border border-dashed border-border/30">
              <div className="p-3 bg-gradient-to-br from-muted/30 to-muted/10 rounded-full w-12 h-12 mx-auto mb-3 flex items-center justify-center">
                <Music className="h-6 w-6" />
              </div>
              <p className="text-sm font-medium">Your queue is empty</p>
              <p className="text-xs mt-1">Add songs to see them here</p>
            </div>
          ) : (
            <>
              {/* Simple list - no virtualization for reliability */}
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
              >
                <SortableContext
                  items={upcomingQueue.map((s, i) => `${s.id}-${i}`)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="min-h-0 flex-1 sm:flex-none sm:h-[25vh] md:h-[40vh] overflow-y-auto overflow-x-hidden pr-1 md:pr-2 space-y-2">
                    {upcomingQueue.map((song, index) => {
                      // If nothing playing (currentSongIndex === -1), actualIndex is just index
                      const actualIndex = currentSongIndex === -1 ? index : currentSongIndex + 1 + index;
                      const isAIQueued = aiQueuedSongIds.has(song.id);
                      const isAutoplayQueued = autoplayQueuedSongIds.has(song.id);
                      const isAutoQueued = isAIQueued || isAutoplayQueued;
                      // Use index in key to handle duplicate songs in queue
                      const sortableId = `${song.id}-${index}`;
                      return (
                        <SortableQueueItem
                          key={sortableId}
                          sortableId={sortableId}
                          song={song}
                          index={index}
                          actualIndex={actualIndex}
                          onRemove={removeFromQueue}
                          onPlay={handlePlaySong}
                          isAIQueued={isAIQueued}
                          isAutoplayQueued={isAutoplayQueued}
                          currentFeedback={isAutoQueued ? getFeedbackForSong(song.id) : null}
                          onFeedback={handleAutoQueueFeedback}
                          onSkipAutoplay={skipAutoplayedSong}
                          aiDJReason={isAIQueued ? aiDJRecommendationReasons[song.id] : undefined}
                        />
                      );
                    })}
                  </div>
                </SortableContext>
              </DndContext>

              <div className="mt-2 md:mt-3 pt-2 md:pt-3 border-t border-border/50 space-y-1.5 md:space-y-2">
                {/* Shuffle and Create Playlist row */}
                <div className="flex gap-1.5 md:gap-2">
                  {/* Shuffle Button */}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={toggleShuffle}
                    className={`flex-1 h-8 md:h-9 text-xs md:text-sm transition-all duration-200 group ${
                      isShuffled
                        ? 'bg-gradient-to-r from-(--aidj-violet)/10 to-(--aidj-magenta)/10 hover:from-(--aidj-violet)/20 hover:to-(--aidj-magenta)/20 border-(--aidj-violet)/30 hover:border-(--aidj-violet)/40 text-(--aidj-violet)'
                        : 'bg-gradient-to-r from-muted/5 to-transparent hover:from-muted/10 hover:to-transparent border-border/50 hover:border-border text-muted-foreground hover:text-foreground'
                    }`}
                    title={isShuffled ? 'Turn off shuffle' : 'Shuffle queue'}
                  >
                    <Shuffle className="mr-1 md:mr-2 h-3.5 w-3.5 md:h-4 md:w-4 group-hover:scale-110 transition-transform" />
                    {isShuffled ? 'Shuffled' : 'Shuffle'}
                  </Button>

                  {/* Create Playlist from Queue Button */}
                  {(currentSong || upcomingQueue.length > 0) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setCreatePlaylistOpen(true)}
                      className="flex-1 h-8 md:h-9 text-xs md:text-sm bg-gradient-to-r from-primary/5 to-transparent hover:from-primary/10 hover:to-transparent border-primary/20 hover:border-primary/30 text-primary/80 hover:text-primary transition-all duration-200 group"
                    >
                      <Plus className="mr-1 md:mr-2 h-3.5 w-3.5 md:h-4 md:w-4 group-hover:scale-110 transition-transform" />
                      Save
                    </Button>
                  )}
                </div>

                {/* Save Radio as Playlist — only visible during a radio session */}
                {isRadioSession && (currentSong || upcomingQueue.length > 0) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setSaveRadioDialogOpen(true)}
                    className="w-full h-8 md:h-9 text-xs md:text-sm bg-gradient-to-r from-warning/5 to-transparent hover:from-warning/10 hover:to-transparent border-warning/20 hover:border-warning/30 text-warning/80 hover:text-warning transition-all duration-200 group"
                  >
                    <Radio className="mr-1 md:mr-2 h-3.5 w-3.5 md:h-4 md:w-4 group-hover:scale-110 transition-transform" />
                    Save Radio as Playlist
                  </Button>
                )}

                {/* Expand Library — artists recommended but not in library (desktop only) */}
                {isRadioSession && radioDiscoveryArtists.length > 0 && (
                  <div className="hidden md:block space-y-2">
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-0.5">
                      <Download className="h-3 w-3" />
                      <span>Expand your library</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {radioDiscoveryArtists.map((artist) => (
                        <button
                          key={artist.name}
                          onClick={() => handleDiscoveryDownload(artist.name)}
                          disabled={downloadingArtist === artist.name}
                          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border transition-all duration-200 bg-gradient-to-r from-(--aidj-emerald)/5 to-transparent border-(--aidj-emerald)/20 hover:border-(--aidj-emerald)/40 text-(--aidj-emerald) hover:from-(--aidj-emerald)/10 hover:to-transparent disabled:opacity-50"
                          title={`Search & download ${artist.name} via Lidarr (${artist.source})`}
                        >
                          {downloadingArtist === artist.name ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3" />
                          )}
                          {artist.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* More Like This Button */}
                {currentSong && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      nudgeMoreLikeThis();
                      toast.success(`Finding more songs like "${currentSong.title || currentSong.name}"...`);
                    }}
                    className="w-full h-8 md:h-9 text-xs md:text-sm bg-gradient-to-r from-(--aidj-violet)/5 to-(--aidj-magenta)/5 hover:from-(--aidj-violet)/10 hover:to-(--aidj-magenta)/10 border-(--aidj-violet)/20 hover:border-(--aidj-violet)/30 text-(--aidj-violet)/80 hover:text-(--aidj-violet) transition-all duration-200 group"
                  >
                    <Sparkles className="mr-1 md:mr-2 h-3.5 w-3.5 md:h-4 md:w-4 group-hover:scale-110 transition-transform" />
                    More Like This
                  </Button>
                )}

                {undoTimeRemaining !== null && undoTimeRemaining > 0 ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={undoClearQueue}
                    className="w-full h-8 md:h-9 text-xs md:text-sm bg-gradient-to-r from-info/5 to-transparent hover:from-info/10 hover:to-transparent border-info/20 hover:border-info/30 text-info/80 hover:text-info transition-all duration-200 group"
                  >
                    <RotateCcw className="mr-1 md:mr-2 h-3.5 w-3.5 md:h-4 md:w-4 group-hover:scale-110 transition-transform" />
                    Undo Clear
                    <span className="ml-auto text-[10px] md:text-xs text-info/60">
                      {undoTimeRemaining >= 60000
                        ? `${Math.floor(undoTimeRemaining / 60000)}m`
                        : `${Math.floor(undoTimeRemaining / 1000)}s`}
                    </span>
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={clearQueue}
                    className="w-full h-8 md:h-9 text-xs md:text-sm bg-gradient-to-r from-destructive/5 to-transparent hover:from-destructive/10 hover:to-transparent border-destructive/20 hover:border-destructive/30 text-destructive/80 hover:text-destructive transition-all duration-200 group"
                  >
                    <Trash2 className="mr-1 md:mr-2 h-3.5 w-3.5 md:h-4 md:w-4 group-hover:scale-110 transition-transform" />
                    Clear Queue
                  </Button>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>
      
      {/* Create Playlist Dialog */}
      <CreatePlaylistDialog
        open={createPlaylistOpen}
        onOpenChange={setCreatePlaylistOpen}
        onSubmit={handleCreatePlaylistFromQueue}
      />

      {/* Save Radio as Playlist Dialog */}
      <CreatePlaylistDialog
        open={saveRadioDialogOpen}
        onOpenChange={setSaveRadioDialogOpen}
        defaultName={radioDefaultName}
        title="Save Radio as Playlist"
        description="Snapshot the current radio queue as a new playlist in your library."
        submitLabel="Save"
        onSubmit={(data) => {
          void saveRadioAsPlaylist(data.name.trim());
        }}
      />
    </div>
  );
}
