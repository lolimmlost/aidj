import { useEffect } from 'react';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { useAudioStore } from '@/lib/stores/audio';

/**
 * Demo only: the player keeps its own saved copy of AI DJ / crossfade / autoplay, and the app only
 * pulls the server preferences into it on the Settings page and the classic dashboard. A guest landing
 * on Glass Home or the Lab therefore played with crossfade 0 and AI DJ off, whatever their preferences
 * said. Load the preferences once per visit and push them into the player. Later toggles still win:
 * they write both places.
 */
export function DemoPlayerDefaults() {
  useEffect(() => {
    if (!isDemoMode()) return;
    let cancelled = false;
    void (async () => {
      await usePreferencesStore.getState().loadPreferences();
      if (cancelled) return;
      const { preferences, error } = usePreferencesStore.getState();
      if (error || !preferences.userId) return; // not loaded (signed out, network): leave the player alone
      const r = preferences.recommendationSettings;
      const p = preferences.playbackSettings;
      const a = useAudioStore.getState();
      if (p.crossfadeDuration > 0) {
        if (!a.crossfadeEnabled) a.setCrossfadeEnabled(true);
        if (a.crossfadeDuration !== p.crossfadeDuration) a.setCrossfadeDuration(p.crossfadeDuration);
      }
      if (a.autoplayEnabled !== r.autoplayEnabled) a.setAutoplayEnabled(r.autoplayEnabled);
      if (a.autoplayBlendMode !== r.autoplayBlendMode) a.setAutoplayBlendMode(r.autoplayBlendMode);
      if (a.autoplayTransitionDuration !== r.autoplayTransitionDuration) a.setAutoplayTransitionDuration(r.autoplayTransitionDuration);
      if (a.autoplaySmartTransitions !== r.autoplaySmartTransitions) a.setAutoplaySmartTransitions(r.autoplaySmartTransitions);
      if (a.aiDJEnabled !== r.aiDJEnabled) a.setAIDJEnabled(r.aiDJEnabled); // last: enabling starts monitoring
    })();
    return () => { cancelled = true; };
  }, []);
  return null;
}
