import { useEffect } from 'react';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { useAudioStore } from '@/lib/stores/audio';

/**
 * The player keeps its own saved copy of AI DJ / crossfade / autoplay, and only the Settings page,
 * the classic dashboard and the AI DJ toggle copied the saved preferences into it. Anyone who opened
 * the app on Glass Home, the Lab or a playlist played with whatever the player had last stored
 * (a new account: crossfade 0, AI DJ off), whatever their preferences said.
 *
 * Load the preferences once per visit and copy them into the player. Every control writes the
 * preferences too, so they are the source of truth and later changes still win.
 */
export function PlayerPreferencesSync() {
  useEffect(() => {
    let cancelled = false;
    void syncPlayerPreferences(() => cancelled);
    return () => { cancelled = true; };
  }, []);
  return null;
}

/** Also when the iPhone app's own Settings page changed them (useNativeAudioEngine). */
export async function syncPlayerPreferences(cancelled = () => false) {
  await usePreferencesStore.getState().loadPreferences();
  if (cancelled()) return;
  const { preferences, error } = usePreferencesStore.getState();
  if (error || !preferences.userId) return; // not loaded (signed out, offline): leave the player alone
  const r = preferences.recommendationSettings;
  const p = preferences.playbackSettings;
  const a = useAudioStore.getState();
  if (typeof p.crossfadeDuration === 'number' && a.crossfadeDuration !== p.crossfadeDuration) a.setCrossfadeDuration(p.crossfadeDuration);
  if (p.crossfadeDuration > 0 && !a.crossfadeEnabled) a.setCrossfadeEnabled(true);
  if (typeof r.autoplayEnabled === 'boolean' && a.autoplayEnabled !== r.autoplayEnabled) a.setAutoplayEnabled(r.autoplayEnabled);
  if (r.autoplayBlendMode && a.autoplayBlendMode !== r.autoplayBlendMode) a.setAutoplayBlendMode(r.autoplayBlendMode);
  if (typeof r.autoplayTransitionDuration === 'number' && a.autoplayTransitionDuration !== r.autoplayTransitionDuration) a.setAutoplayTransitionDuration(r.autoplayTransitionDuration);
  if (typeof r.autoplaySmartTransitions === 'boolean' && a.autoplaySmartTransitions !== r.autoplaySmartTransitions) a.setAutoplaySmartTransitions(r.autoplaySmartTransitions);
  // last: turning AI DJ on starts it watching the queue
  if (typeof r.aiDJEnabled === 'boolean' && a.aiDJEnabled !== r.aiDJEnabled) a.setAIDJEnabled(r.aiDJEnabled, { save: false });
}
