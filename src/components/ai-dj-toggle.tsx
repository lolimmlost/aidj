// AI DJ Toggle Component
// Story 3.9: AI DJ Toggle Mode
//
// Simple tap-to-toggle button for AI DJ
// Feedback on AI recommendations is given in the Queue Panel (like/dislike individual songs)

import { useEffect, useState, useCallback } from 'react';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { Loader2, Wand2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

interface AIDJToggleProps {
  compact?: boolean;
}

export function AIDJToggle({ compact = false }: AIDJToggleProps) {
  const {
    aiDJEnabled,
    aiDJLastQueueTime,
    aiDJIsLoading,
    aiDJError,
    aiQueuedSongIds,
    setAIDJEnabled,
  } = useAudioStore();

  const {
    preferences,
    setRecommendationSettings,
  } = usePreferencesStore();

  const [isUpdating, setIsUpdating] = useState(false);
  const [showLoading, setShowLoading] = useState(false);

  // Delay showing loading spinner to avoid flicker for fast operations
  useEffect(() => {
    let timeout: NodeJS.Timeout;
    if (aiDJIsLoading) {
      timeout = setTimeout(() => setShowLoading(true), 500); // Only show after 500ms
    } else {
      setShowLoading(false);
    }
    return () => clearTimeout(timeout);
  }, [aiDJIsLoading]);

  // Handle toggle - turn AI DJ on/off
  const handleToggle = useCallback(async () => {
    if (isUpdating) return;

    setIsUpdating(true);
    const newState = !aiDJEnabled;

    try {
      // Update local store immediately for responsive UI
      setAIDJEnabled(newState, { save: false });
      // Persist to database (once, here)
      // setRecommendationSettings reports failure by returning false, not throwing
      if (!(await setRecommendationSettings({ aiDJEnabled: newState }))) throw new Error('save failed');
      // No toast - the button state change is enough visual feedback
    } catch (error) {
      console.error('Failed to update AI DJ setting:', error);
      // Revert on error
      setAIDJEnabled(!newState, { save: false });
      toast.error('Failed to toggle AI DJ');
    } finally {
      setIsUpdating(false);
    }
  }, [aiDJEnabled, isUpdating, setAIDJEnabled, setRecommendationSettings]);

  // Sync preferences → audio store on load or external preference changes.
  // Only react to preferences changes (not audio store changes) to avoid
  // a race condition where the effect reverts a user toggle before the
  // async preference update completes.
  //
  // #486: this only copies — it never saves — and it waits until the account's preferences have
  // loaded (userId set). Before that the store holds defaults (aiDJEnabled: false), and saving them
  // turned AI DJ off for the account just by opening /dj.
  const prefsLoaded = !!preferences.userId;
  useEffect(() => {
    if (!prefsLoaded) return;
    const prefValue = preferences.recommendationSettings.aiDJEnabled;
    const currentAudioValue = useAudioStore.getState().aiDJEnabled;
    if (prefValue !== currentAudioValue) {
      setAIDJEnabled(prefValue, { save: false });
    }
  }, [prefsLoaded, preferences.recommendationSettings.aiDJEnabled, setAIDJEnabled]);

  // Switch toggle handler for full mode
  const handleSwitchToggle = async (checked: boolean) => {
    setIsUpdating(true);
    try {
      setAIDJEnabled(checked, { save: false });
      // setRecommendationSettings reports failure by returning false, not throwing
      if (!(await setRecommendationSettings({ aiDJEnabled: checked }))) throw new Error('save failed');
      // No toast - switch state is enough visual feedback
    } catch (error) {
      console.error('Failed to update AI DJ setting:', error);
      setAIDJEnabled(!checked, { save: false });
      toast.error('Failed to toggle AI DJ');
    } finally {
      setIsUpdating(false);
    }
  };

  // Calculate time since last queue
  const getTimeSinceLastQueue = (): string => {
    if (aiDJLastQueueTime === 0) return '';

    const secondsAgo = Math.floor((Date.now() - aiDJLastQueueTime) / 1000);

    if (secondsAgo < 60) return `${secondsAgo}s ago`;
    if (secondsAgo < 3600) return `${Math.floor(secondsAgo / 60)}m ago`;
    return `${Math.floor(secondsAgo / 3600)}h ago`;
  };

  // Determine status indicator
  const getStatusIndicator = () => {
    if (!aiDJEnabled) {
      return {
        color: 'text-muted-foreground',
        text: 'AI DJ Off',
        bgColor: 'bg-muted',
      };
    }

    if (aiDJIsLoading) {
      return {
        color: 'text-warning',
        text: 'AI DJ fetching songs...',
        bgColor: 'bg-warning/10',
      };
    }

    if (aiDJError) {
      return {
        color: 'text-destructive',
        text: `AI DJ failed: ${aiDJError}`,
        bgColor: 'bg-destructive/10',
      };
    }

    if (aiDJLastQueueTime > 0) {
      const timeSince = getTimeSinceLastQueue();
      return {
        color: 'text-success',
        text: `AI DJ queued ${aiQueuedSongIds.size} songs • ${timeSince}`,
        bgColor: 'bg-success/10',
      };
    }

    return {
      color: 'text-success',
      text: 'AI DJ Active • Watching queue',
      bgColor: 'bg-success/10',
    };
  };

  const status = getStatusIndicator();

  // Check if AI is globally disabled
  const isAIDisabled = !preferences.recommendationSettings.aiEnabled;

  if (isAIDisabled) {
    // Don't show AI DJ toggle if AI is globally disabled
    return null;
  }

  // Compact mode (for mobile/audio player)
  // Simple tap-to-toggle button
  if (compact) {
    const isDisabled = isUpdating;
    const hasError = !!aiDJError;

    // Button tooltip based on state
    const getTooltip = () => {
      if (showLoading) return 'AI DJ is finding songs...';
      if (hasError) return `AI DJ error: ${aiDJError}`;
      if (aiDJEnabled) return 'AI DJ is on - tap to turn off';
      return 'AI DJ is off - tap to turn on';
    };

    return (
      <button
        className={cn(
          'relative flex items-center justify-center rounded-full transition-all duration-200',
          'h-9 w-9 select-none',
          // Off state
          !aiDJEnabled && !showLoading && 'bg-muted/50 text-muted-foreground hover:bg-muted',
          // On state - subtle glow
          aiDJEnabled && !showLoading && !hasError && 'bg-primary/10 text-primary hover:bg-primary/20',
          // Loading state
          showLoading && 'bg-warning/10 text-warning',
          // Error state
          hasError && 'bg-destructive/10 text-destructive',
          // Disabled
          isDisabled && 'opacity-50 cursor-not-allowed',
        )}
        disabled={isDisabled}
        title={getTooltip()}
        aria-label={getTooltip()}
        onClick={handleToggle}
      >
        {/* Icon */}
        {showLoading ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Wand2 className={cn(
            'h-4 w-4 transition-transform',
            aiDJEnabled && 'drop-shadow-sm',
          )} />
        )}

        {/* AI DJ enabled indicator - small dot */}
        {aiDJEnabled && !showLoading && (
          <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-success animate-pulse" />
        )}

        {/* Queue count badge */}
        {aiDJEnabled && aiQueuedSongIds.size > 0 && !showLoading && (
          <span className="absolute -bottom-1 -right-1 h-4 min-w-4 px-1 rounded-full bg-primary text-[10px] font-bold text-primary-foreground flex items-center justify-center">
            {aiQueuedSongIds.size > 9 ? '9+' : aiQueuedSongIds.size}
          </span>
        )}
      </button>
    );
  }

  // Full mode (for settings page)
  return (
    <div className="flex flex-col gap-3">
      {/* Header row with toggle */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Wand2 className="h-4 w-4 text-primary" />
          <Label
            htmlFor="ai-dj-toggle-full"
            className="text-sm font-medium cursor-pointer select-none"
          >
            AI DJ Mode
          </Label>
          {showLoading && (
            <Loader2 className="w-4 h-4 animate-spin text-warning" />
          )}
        </div>
        <Switch
          id="ai-dj-toggle-full"
          checked={aiDJEnabled}
          onCheckedChange={handleSwitchToggle}
          disabled={isUpdating}
          aria-label="Toggle AI DJ Mode"
        />
      </div>

      {/* Status indicator */}
      <div
        className={cn(
          'px-3 py-2 rounded-lg text-xs font-medium transition-colors',
          status.bgColor,
          status.color,
        )}
        role="status"
        aria-live="polite"
      >
        {status.text}
      </div>

      {/* Help Text */}
      <p className="text-xs text-muted-foreground">
        When enabled, AI DJ automatically adds similar songs to your queue. Like or dislike AI recommendations in the queue panel to improve suggestions.
      </p>
    </div>
  );
}
