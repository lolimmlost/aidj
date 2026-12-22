import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { usePreferencesStore } from '../preferences';
import { act, renderHook, waitFor } from '@testing-library/react';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('Preferences Store Tests', () => {
  const mockPreferencesData = {
    id: 'pref-123',
    userId: 'user-123',
    recommendationSettings: {
      aiEnabled: true,
      frequency: 'always' as const,
      styleBasedPlaylists: true,
    },
    playbackSettings: {
      volume: 0.5,
      autoplayNext: true,
      crossfadeDuration: 0,
      defaultQuality: 'high' as const,
    },
    notificationSettings: {
      browserNotifications: false,
      downloadCompletion: true,
      recommendationUpdates: true,
    },
    dashboardLayout: {
      showRecommendations: true,
      showRecentlyPlayed: true,
      widgetOrder: ['recommendations', 'recentlyPlayed'],
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    // Clear localStorage
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Initial State', () => {
    it('should have default preferences on initialization', () => {
      const { result } = renderHook(() => usePreferencesStore());

      expect(result.current.preferences).toBeDefined();
      expect(result.current.preferences.recommendationSettings.aiEnabled).toBe(true);
      expect(result.current.preferences.playbackSettings.volume).toBe(0.5);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.error).toBe(null);
    });
  });

  describe('loadPreferences', () => {
    it('should load preferences from API successfully', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: mockPreferencesData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.loadPreferences();
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockFetch).toHaveBeenCalledWith('/api/preferences', {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
      });

      expect(result.current.preferences).toEqual(mockPreferencesData);
      expect(result.current.error).toBe(null);
    });

    it('should set error state when API call fails', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.loadPreferences();
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.error).toBe('Failed to load preferences');
    });

    it('should handle network errors gracefully', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.loadPreferences();
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.error).toBe('Network error');
    });
  });

  describe('updatePreferences', () => {
    it('should update preferences via API successfully', async () => {
      const updatedData = {
        ...mockPreferencesData,
        playbackSettings: {
          ...mockPreferencesData.playbackSettings,
          volume: 0.8,
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: updatedData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.updatePreferences({
          playbackSettings: { ...mockPreferencesData.playbackSettings, volume: 0.8 },
        });
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockFetch).toHaveBeenCalledWith('/api/preferences', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({
          playbackSettings: { ...mockPreferencesData.playbackSettings, volume: 0.8 },
        }),
      });

      expect(result.current.preferences.playbackSettings.volume).toBe(0.8);
      expect(result.current.error).toBe(null);
    });

    it('should set error state when update fails', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.updatePreferences({
          playbackSettings: { ...mockPreferencesData.playbackSettings, volume: 0.8 },
        });
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.error).toBe('Failed to update preferences');
    });
  });

  describe('setRecommendationSettings', () => {
    it('should update recommendation settings', async () => {
      const updatedData = {
        ...mockPreferencesData,
        recommendationSettings: {
          aiEnabled: false,
          frequency: 'daily' as const,
          styleBasedPlaylists: false,
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: updatedData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.setRecommendationSettings({
          aiEnabled: false,
          frequency: 'daily',
        });
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockFetch).toHaveBeenCalled();
    });
  });

  describe('setPlaybackSettings', () => {
    it('should update playback settings', async () => {
      const updatedData = {
        ...mockPreferencesData,
        playbackSettings: {
          ...mockPreferencesData.playbackSettings,
          volume: 0.7,
          autoplayNext: false,
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: updatedData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.setPlaybackSettings({
          volume: 0.7,
          autoplayNext: false,
        });
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockFetch).toHaveBeenCalled();
    });
  });

  describe('setNotificationSettings', () => {
    it('should update notification settings', async () => {
      const updatedData = {
        ...mockPreferencesData,
        notificationSettings: {
          browserNotifications: true,
          downloadCompletion: false,
          recommendationUpdates: false,
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: updatedData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.setNotificationSettings({
          browserNotifications: true,
          downloadCompletion: false,
        });
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockFetch).toHaveBeenCalled();
    });
  });

  describe('setDashboardLayout', () => {
    it('should update dashboard layout', async () => {
      const updatedData = {
        ...mockPreferencesData,
        dashboardLayout: {
          showRecommendations: false,
          showRecentlyPlayed: false,
          widgetOrder: ['recentlyPlayed', 'recommendations'],
        },
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: updatedData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.setDashboardLayout({
          showRecommendations: false,
          showRecentlyPlayed: false,
        });
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockFetch).toHaveBeenCalled();
    });
  });

  describe('reset', () => {
    it('should reset preferences to default state', () => {
      const { result } = renderHook(() => usePreferencesStore());

      act(() => {
        result.current.reset();
      });

      expect(result.current.preferences.recommendationSettings.aiEnabled).toBe(true);
      expect(result.current.preferences.playbackSettings.volume).toBe(0.5);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.error).toBe(null);
    });
  });

  describe('saving (optimistic, honest)', () => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) });
    const withVolume = (volume: number) => ({
      ...mockPreferencesData,
      playbackSettings: { ...mockPreferencesData.playbackSettings, volume },
    });

    beforeEach(() => {
      usePreferencesStore.setState({ preferences: withVolume(0.5) as never, isLoading: false, isSaving: false, error: null });
    });

    it('applies the change before the server answers, and never touches isLoading', async () => {
      let resolve!: (v: unknown) => void;
      mockFetch.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
      const p = usePreferencesStore.getState().setPlaybackSettings({ volume: 0.9 });
      expect(usePreferencesStore.getState().preferences.playbackSettings.volume).toBe(0.9);
      expect(usePreferencesStore.getState().isSaving).toBe(true);
      expect(usePreferencesStore.getState().isLoading).toBe(false);
      resolve(json(withVolume(0.9)));
      await expect(p).resolves.toBe(true);
      expect(usePreferencesStore.getState().isSaving).toBe(false);
    });

    it('rolls back and resolves false when the save fails', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(usePreferencesStore.getState().setPlaybackSettings({ volume: 0.9 })).resolves.toBe(false);
      const s = usePreferencesStore.getState();
      expect(s.preferences.playbackSettings.volume).toBe(0.5);
      expect(s.error).toBe('Failed to update preferences');
      expect(s.isSaving).toBe(false);
    });

    // This copy can be older than the server's: the iPhone's own Settings page, another device.
    it('sends only the fields that changed, not its whole copy', async () => {
      const sent = () => JSON.parse(mockFetch.mock.calls.at(-1)![1].body as string);
      const s = usePreferencesStore.getState();
      mockFetch.mockImplementation(async () => json(withVolume(0.5)));
      await s.setPlaybackSettings({ safeMode: true });
      expect(sent()).toEqual({ playbackSettings: { safeMode: true } });
      await s.setRecommendationSettings({ aiDJEnabled: true });
      expect(sent()).toEqual({ recommendationSettings: { aiDJEnabled: true } });
      await s.setNotificationSettings({ downloadCompletion: false });
      expect(sent()).toEqual({ notificationSettings: { downloadCompletion: false } });
      await s.setDashboardLayout({ showRecentlyPlayed: false });
      expect(sent()).toEqual({ dashboardLayout: { showRecentlyPlayed: false } });
    });

    it('ignores a late reply from an older save', async () => {
      let first!: (v: unknown) => void;
      mockFetch.mockReturnValueOnce(new Promise((r) => { first = r; }));
      mockFetch.mockResolvedValueOnce(json(withVolume(0.8)));
      const p1 = usePreferencesStore.getState().setPlaybackSettings({ volume: 0.6 });
      await usePreferencesStore.getState().setPlaybackSettings({ volume: 0.8 });
      first(json(withVolume(0.6)));
      await p1;
      expect(usePreferencesStore.getState().preferences.playbackSettings.volume).toBe(0.8);
    });
  });

  describe('localStorage persistence', () => {
    it('should persist preferences to localStorage', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: mockPreferencesData }),
      });

      const { result } = renderHook(() => usePreferencesStore());

      await act(async () => {
        await result.current.loadPreferences();
      });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // Check localStorage
      const stored = localStorage.getItem('user-preferences-storage');
      expect(stored).toBeTruthy();

      if (stored) {
        const parsed = JSON.parse(stored);
        expect(parsed.state.preferences).toBeDefined();
      }
    });
  });
});
