import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { DEFAULT_USER_PREFERENCES } from '@/lib/utils/preference-merge';
import { syncPlayerPreferences } from '../PlayerPreferencesSync';

describe('syncPlayerPreferences', () => {
  const fetchMock = vi.fn();
  const account = {
    ...DEFAULT_USER_PREFERENCES,
    userId: 'u1',
    playbackSettings: { ...DEFAULT_USER_PREFERENCES.playbackSettings, crossfadeDuration: 8 },
    recommendationSettings: { ...DEFAULT_USER_PREFERENCES.recommendationSettings, aiDJDripInterval: 5 },
  };
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    useAudioStore.setState({ crossfadeDuration: 3 });
    usePreferencesStore.getState().reset();
  });
  afterEach(() => { fetchMock.mockReset(); vi.unstubAllGlobals(); });

  it("brings the account's settings into the stores without saving anything back", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: account }) });
    await syncPlayerPreferences();
    expect(useAudioStore.getState().crossfadeDuration).toBe(8);
    expect(usePreferencesStore.getState().preferences.recommendationSettings.aiDJDripInterval).toBe(5);
    expect(fetchMock.mock.calls.map(([, init]) => (init as RequestInit).method)).toEqual(['GET']);
  });

  it("leaves the player alone when they can't be read", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    await syncPlayerPreferences();
    expect(useAudioStore.getState().crossfadeDuration).toBe(3);
  });
});
