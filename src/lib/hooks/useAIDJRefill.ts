import { useEffect } from 'react';
import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';

/**
 * The AI DJ keeps Up next from running out on the device that plays. It used to be asked only after a Next,
 * and not after the first one: a list of one or two songs was over before it had been asked at all.
 * In the iPhone app useNativeAudioEngine does this, further ahead: a locked phone can't ask.
 */
export function useAIDJRefill({ enabled = true }: { enabled?: boolean } = {}): void {
  useEffect(() => {
    if (!enabled) return;
    const look = (s: ReturnType<typeof useAudioStore.getState>, before?: typeof s) => {
      if (before && s.playlist === before.playlist && s.currentSongIndex === before.currentSongIndex
        && s.isPlaying === before.isPlaying && s.aiDJEnabled === before.aiDJEnabled) return;
      if (!s.isPlaying || !s.aiDJEnabled || s.aiDJIsLoading || s.repeatMode !== 'off' || s.currentSongIndex < 0) return;
      const low = usePreferencesStore.getState().preferences.recommendationSettings.aiDJQueueThreshold ?? 2;
      if (s.playlist.length - s.currentSongIndex - 1 <= low) void s.monitorQueueForAIDJ();
    };
    look(useAudioStore.getState());
    return useAudioStore.subscribe(look);
  }, [enabled]);
}
