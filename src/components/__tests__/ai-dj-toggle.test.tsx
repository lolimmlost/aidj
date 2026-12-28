import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';

// #486: opening /dj turned AI DJ off for the account. The toggle copied the not-yet-loaded default
// preferences (aiDJEnabled: false) into the player, and that copy also saved them.

const { audio } = vi.hoisted(() => {
  const audio = {
    aiDJEnabled: true,
    aiDJLastQueueTime: 0,
    aiDJIsLoading: false,
    aiDJError: null,
    aiQueuedSongIds: new Set<string>(),
    setAIDJEnabled: vi.fn((enabled: boolean) => { audio.aiDJEnabled = enabled; }),
  };
  return { audio };
});
vi.mock('@/lib/stores/audio', () => {
  const useAudioStore = Object.assign(() => audio, { getState: () => audio });
  return { useAudioStore };
});
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

import { usePreferencesStore } from '@/lib/stores/preferences';
import { AIDJToggle } from '../ai-dj-toggle';

function setPrefs(aiDJEnabled: boolean, userId?: string) {
  const p = usePreferencesStore.getState().preferences;
  usePreferencesStore.setState({
    preferences: { ...p, userId, recommendationSettings: { ...p.recommendationSettings, aiDJEnabled } },
  });
}

describe('AIDJToggle preference sync (#486)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    audio.aiDJEnabled = true;
    audio.setAIDJEnabled.mockClear();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  it('does not touch the player or save while preferences are still defaults', () => {
    setPrefs(false, undefined); // defaults, not loaded yet
    render(<AIDJToggle />);
    expect(audio.setAIDJEnabled).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(audio.aiDJEnabled).toBe(true);
  });

  it('copies loaded preferences into the player without saving them back', () => {
    setPrefs(true, undefined);
    render(<AIDJToggle />);
    act(() => setPrefs(false, 'user-1')); // the account's saved value arrives
    expect(audio.setAIDJEnabled).toHaveBeenCalledWith(false, { save: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
