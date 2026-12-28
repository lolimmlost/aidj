import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  DEFAULT_USER_PREFERENCES,
  mergeRecommendationSettings,
  mergePlaybackSettings,
  mergeNotificationSettings,
  mergeDashboardLayout,
} from '../utils/preference-merge';

// Types matching database schema
// Story 7.1: Source mode for recommendations
export type SourceMode = 'library' | 'discovery' | 'mix';

export interface RecommendationSettings {
  aiEnabled: boolean;
  frequency: 'always' | 'daily' | 'weekly';
  styleBasedPlaylists: boolean;
  useFeedbackForPersonalization: boolean;
  enableSeasonalRecommendations?: boolean;
  syncFeedbackToNavidrome?: boolean; // Story 3.9: Sync thumbs up/down to Navidrome star
  // Story 3.9: AI DJ Mode
  aiDJEnabled: boolean;
  aiDJQueueThreshold: number;
  aiDJBatchSize: number;
  aiDJUseCurrentContext: boolean;
  // Story 7.1: Source Mode Toggle
  sourceMode: SourceMode;
  mixRatio: number; // Percentage of library songs in mix mode (0-100)
  // Story 7.5: Harmonic Mixing Settings
  harmonicMixingEnabled?: boolean; // Show BPM/key compatibility in recommendations
  harmonicMixingMode?: 'strict' | 'flexible' | 'off'; // Strictness of harmonic matching
  bpmTolerance?: number; // Max BPM difference percentage (default: 6%)
  // DJ Matching Settings (BPM/Energy/Key)
  djMatchingEnabled?: boolean; // Enable BPM/energy/key scoring for AI DJ recommendations
  bpmAnalysisEnabled?: boolean; // Auto-analyze BPM during playback using Web Audio API
  djMatchingMinScore?: number; // Minimum DJ score threshold (0-1, default: 0.5)
  // Queue Seeding - inject recommendations throughout queue immediately
  aiDJSeedQueueEnabled?: boolean; // Seed recommendations throughout queue when AI DJ is enabled
  aiDJSeedDensity?: number; // How many recommendations per 10 songs (1-5, default: 2)
  // "More like this": how many picks per tap, and over how many upcoming songs they're spread
  moreLikeThisCount?: number; // 1-10, default 5
  moreLikeThisSpread?: number; // 3-30, default 10
  // Drip-feed model: add 1 recommendation every N songs (2-5, default: 3)
  aiDJDripInterval?: number;
  // Playlist Autoplay Queueing with Smart Transitions
  autoplayEnabled: boolean; // Master toggle for autoplay when playlist ends
  autoplayBlendMode: 'crossfade' | 'silence' | 'reverb_tail'; // Transition effect between songs
  autoplayTransitionDuration: number; // Duration in seconds (1-10)
  autoplaySmartTransitions: boolean; // Use AI to determine optimal transition type
}

export interface PlaybackSettings {
  volume: number;
  autoplayNext: boolean;
  crossfadeDuration: number;
  defaultQuality: 'low' | 'medium' | 'high';
  safeMode?: boolean; // PG/SFW mode — filter explicit content from recommendations
  scrobbleThreshold?: number; // % of a song played before it counts as a play (default 50)
}

export interface NotificationSettings {
  browserNotifications: boolean;
  downloadCompletion: boolean;
  recommendationUpdates: boolean;
}

export interface DashboardLayout {
  showRecommendations: boolean;
  showRecentlyPlayed: boolean;
  widgetOrder: string[];
}

export interface UserPreferences {
  id?: string;
  userId?: string;
  recommendationSettings: RecommendationSettings;
  playbackSettings: PlaybackSettings;
  notificationSettings: NotificationSettings;
  dashboardLayout: DashboardLayout;
  onboardingStatus?: import('@/lib/db/schema/preferences.schema').OnboardingStatusData | null;
  createdAt?: Date;
  updatedAt?: Date;
}

interface PreferencesState {
  preferences: UserPreferences;
  /** Loading from the server (not saving: a save must not unmount the settings forms). */
  isLoading: boolean;
  /** A save is in flight. */
  isSaving: boolean;
  error: string | null;

  // Actions
  loadPreferences: () => Promise<void>;
  /**
   * Applies the change at once (optimistic), then saves it. Resolves false when the save failed:
   * the change is rolled back and `error` is set. Never rejects.
   * `send`: what goes to the server when that's less than what is shown (the setters below send only
   * the fields that changed: the rest of this copy may be older than the server's).
   */
  updatePreferences: (preferences: Partial<UserPreferences>, send?: unknown) => Promise<boolean>;
  setRecommendationSettings: (settings: Partial<RecommendationSettings>) => Promise<boolean>;
  setPlaybackSettings: (settings: Partial<PlaybackSettings>) => Promise<boolean>;
  setNotificationSettings: (settings: Partial<NotificationSettings>) => Promise<boolean>;
  setDashboardLayout: (layout: Partial<DashboardLayout>) => Promise<boolean>;
  reset: () => void;
}

// Orders overlapping saves (see updatePreferences).
let saveSeq = 0;

export const usePreferencesStore = create<PreferencesState>()(
  persist(
    (set, get) => ({
      preferences: DEFAULT_USER_PREFERENCES,
      isLoading: false,
      isSaving: false,
      error: null,

      // Load preferences from backend
      loadPreferences: async () => {
        set({ isLoading: true, error: null });
        try {
          const response = await fetch('/api/preferences', {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
            },
            credentials: 'include',
          });

          if (!response.ok) {
            throw new Error('Failed to load preferences');
          }

          const { data } = await response.json();
          set({
            preferences: data,
            isLoading: false,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Failed to load preferences';
          set({
            error: message,
            isLoading: false,
          });
          console.error('Error loading preferences:', error);
        }
      },

      // Update preferences on backend
      updatePreferences: async (updates: Partial<UserPreferences>, send: unknown = updates) => {
        const seq = ++saveSeq;
        const previous = get().preferences;
        set({ preferences: { ...previous, ...updates }, isSaving: true, error: null });
        try {
          const response = await fetch('/api/preferences', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify(send),
          });

          if (!response.ok) {
            throw new Error('Failed to update preferences');
          }

          const { data } = await response.json();
          // Only the newest save's answer is applied: an older reply arriving late would undo
          // a change made after it.
          if (seq === saveSeq) set({ preferences: data, isSaving: false });
          return true;
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Failed to update preferences';
          // Roll back only the fields this save touched, keeping later edits.
          const rollback = Object.fromEntries(
            Object.keys(updates).map((k) => [k, previous[k as keyof UserPreferences]]),
          ) as Partial<UserPreferences>;
          set((state) => ({
            preferences: { ...state.preferences, ...rollback },
            error: message,
            isSaving: seq === saveSeq ? false : state.isSaving,
          }));
          console.error('Error updating preferences:', error);
          return false;
        }
      },

      // Set recommendation settings using merge utility
      setRecommendationSettings: async (settings: Partial<RecommendationSettings>) => {
        const current = get().preferences;
        const mergedSettings = mergeRecommendationSettings(
          current.recommendationSettings,
          settings
        );
        return get().updatePreferences({
          recommendationSettings: mergedSettings,
        }, { recommendationSettings: settings });
      },

      // Set playback settings using merge utility
      setPlaybackSettings: async (settings: Partial<PlaybackSettings>) => {
        const current = get().preferences;
        const mergedSettings = mergePlaybackSettings(
          current.playbackSettings,
          settings
        );
        return get().updatePreferences({
          playbackSettings: mergedSettings,
        }, { playbackSettings: settings });
      },

      // Set notification settings using merge utility
      setNotificationSettings: async (settings: Partial<NotificationSettings>) => {
        const current = get().preferences;
        const mergedSettings = mergeNotificationSettings(
          current.notificationSettings,
          settings
        );
        return get().updatePreferences({
          notificationSettings: mergedSettings,
        }, { notificationSettings: settings });
      },

      // Set dashboard layout using merge utility
      setDashboardLayout: async (layout: Partial<DashboardLayout>) => {
        const current = get().preferences;
        const mergedLayout = mergeDashboardLayout(
          current.dashboardLayout,
          layout
        );
        return get().updatePreferences({
          dashboardLayout: mergedLayout,
        }, { dashboardLayout: layout });
      },

      // Reset to default preferences using centralized defaults
      reset: () => {
        set({
          preferences: DEFAULT_USER_PREFERENCES,
          isLoading: false,
          isSaving: false,
          error: null,
        });
      },
    }),
    {
      name: 'user-preferences-storage', // localStorage key
      partialize: (state) => ({ preferences: state.preferences }), // Only persist preferences, not loading/error state
    }
  )
);
