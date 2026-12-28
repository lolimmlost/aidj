/**
 * Feature Flags Configuration
 *
 * Controls feature rollout for new functionality.
 * Flags can be set via environment variables or localStorage.
 */

export interface FeatureFlags {
  // Phase 1: HLS Streaming for network resilience
  hlsStreaming: {
    enabled: boolean;
    fallbackOnError: boolean; // Fall back to direct stream on HLS errors
  };

  // Phase 2: Server-side playback state
  serverPlaybackState: {
    enabled: boolean;
    syncInterval: number; // ms between syncs
  };

  // Phase 3: Device management / jukebox mode
  // Planned for the iOS app: others on the same Wi-Fi see what's playing and add songs, if you
  // allow it. The plan is at "LATER: a live jukebox" in mobile/ios-plugin/NativeAudioPlugin.swift.
  jukeboxMode: {
    enabled: boolean;
    allowMultipleDevices: boolean;
    showDeviceSelector: boolean;
  };

  // Phase 4: Aurral-enhanced recommendations
  aurralRecommendations: {
    enabled: boolean;
    similarArtistWeight: number; // Weight for Aurral similar-artist candidates (0-1)
    genreBoostWeight: number;    // Weight for Aurral genre/tag scoring boost (0-1)
  };

  // Phase 5: Transition-learning re-ranking (directed A→B transition graph)
  transitionLearning: {
    enabled: boolean;      // OFF by default — mining + scorer signal both gate on this
    weight: number;        // scorer weight when enabled (Step 4)
    minSupport: number;    // raw totalCount gate: below this an edge is treated as noise
    halfLifeDays: number;  // recency decay half-life used when mining the graph
  };

  // Glass design, the default since 1.6. Per device: the ☰ menu switch or
  // `?glass=1` / `?glass=0` on any page turns it on or off (see useGlassUi).
  glassUi: {
    enabled: boolean;
  };
}

/** Glass is on unless this device switched it off; also what the server renders. */
export const GLASS_UI_DEFAULT = true;

const defaultFlags: FeatureFlags = {
  hlsStreaming: {
    enabled: false, // Disabled by default until fully tested
    fallbackOnError: true,
  },
  serverPlaybackState: {
    enabled: false,
    syncInterval: 5000,
  },
  jukeboxMode: {
    enabled: false,
    allowMultipleDevices: true,
    showDeviceSelector: false,
  },
  aurralRecommendations: {
    enabled: true, // Enabled by default — uses cached data only, no API overhead
    similarArtistWeight: 0.9,
    genreBoostWeight: 0.15,
  },
  transitionLearning: {
    enabled: false, // OFF until validated for a user (see docs/design/transition-learning-plan.md)
    weight: 0.10,
    minSupport: 3,
    halfLifeDays: 120,
  },
  glassUi: {
    enabled: GLASS_UI_DEFAULT,
  },
};

/**
 * Get feature flags from environment or localStorage
 */
function loadFeatureFlags(): FeatureFlags {
  const flags = { ...defaultFlags };

  if (typeof window !== 'undefined') {
    // Client-side: check localStorage for overrides
    const stored = localStorage.getItem('featureFlags');
    if (stored) {
      try {
        const parsed = JSON.parse(stored);
        return mergeFlags(flags, parsed);
      } catch {
        // Ignore invalid stored flags
      }
    }
  } else {
    // Server-side: check environment variables
    if (process.env.FEATURE_HLS_STREAMING === 'true') {
      flags.hlsStreaming.enabled = true;
    }
    if (process.env.FEATURE_SERVER_PLAYBACK === 'true') {
      flags.serverPlaybackState.enabled = true;
    }
    if (process.env.FEATURE_JUKEBOX === 'true') {
      flags.jukeboxMode.enabled = true;
      flags.jukeboxMode.showDeviceSelector = true;
    }
    if (process.env.FEATURE_AURRAL_RECOMMENDATIONS === 'false') {
      flags.aurralRecommendations.enabled = false;
    }
    if (process.env.FEATURE_TRANSITION_LEARNING === 'true') {
      flags.transitionLearning.enabled = true;
    }
  }

  return flags;
}

/**
 * Deep merge feature flags
 */
function mergeFlags(
  base: FeatureFlags,
  overrides: Partial<FeatureFlags>
): FeatureFlags {
  const result = { ...base };

  for (const key of Object.keys(overrides) as (keyof FeatureFlags)[]) {
    if (overrides[key] && typeof overrides[key] === 'object') {
      (result as Record<string, unknown>)[key] = { ...base[key], ...overrides[key] };
    }
  }

  return result;
}

// Singleton instance
let features: FeatureFlags | null = null;

/**
 * Get current feature flags
 */
export function getFeatureFlags(): FeatureFlags {
  if (!features) {
    features = loadFeatureFlags();
  }
  return features;
}

/**
 * Check if a specific feature is enabled
 */
export function isFeatureEnabled(
  feature: 'hlsStreaming' | 'serverPlaybackState' | 'jukeboxMode' | 'aurralRecommendations' | 'transitionLearning' | 'glassUi'
): boolean {
  return getFeatureFlags()[feature].enabled;
}

/**
 * Update feature flags (client-side only)
 * Persists to localStorage
 */
export function setFeatureFlags(updates: Partial<FeatureFlags>): void {
  if (typeof window === 'undefined') {
    console.warn('[Features] Cannot update flags server-side');
    return;
  }

  const current = getFeatureFlags();
  const updated = mergeFlags(current, updates);
  features = updated;

  localStorage.setItem('featureFlags', JSON.stringify(updated));
  console.log('[Features] Updated flags:', updated);
}

/**
 * Reset feature flags to defaults
 */
export function resetFeatureFlags(): void {
  features = { ...defaultFlags };

  if (typeof window !== 'undefined') {
    localStorage.removeItem('featureFlags');
  }
}
