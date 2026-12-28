import { describe, it, expect, vi, beforeEach } from 'vitest';

// #431: signing out left the previous account's queue, preferences, pins and offline data in the
// browser, and the music kept playing.

const { signOut } = vi.hoisted(() => ({ signOut: vi.fn(async () => ({})) }));
vi.mock('@/lib/auth/auth-client', () => ({ default: { signOut } }));

import { useAudioStore } from '@/lib/stores/audio';
import { usePreferencesStore } from '@/lib/stores/preferences';
import { clearUserData, signOutAndClear } from '../sign-out';

describe('sign out (#431)', () => {
  beforeEach(() => {
    localStorage.clear();
    signOut.mockClear();
  });

  it('removes the account data and keeps it removed when the player saves on unload', async () => {
    useAudioStore.setState({ currentTime: 42 });
    usePreferencesStore.setState({ preferences: { ...usePreferencesStore.getState().preferences, userId: 'u1' } });
    localStorage.setItem('aidj-library-pins', '["a"]');
    localStorage.setItem('aidj-page-transitions', 'on'); // device setting: stays
    expect(localStorage.getItem('audio-player-storage')).not.toBeNull();

    await clearUserData();

    expect(localStorage.getItem('audio-player-storage')).toBeNull();
    expect(localStorage.getItem('user-preferences-storage')).toBeNull();
    expect(localStorage.getItem('aidj-library-pins')).toBeNull();
    expect(localStorage.getItem('aidj-page-transitions')).toBe('on');

    // what usePlaybackStateSync does on pagehide/beforeunload
    useAudioStore.getState().setCurrentTime(99);
    useAudioStore.getState().setWasPlayingBeforeUnload(true);
    expect(localStorage.getItem('audio-player-storage')).toBeNull();
  });

  it('pauses the audio, signs out, and reloads onto /login even if the server call fails', async () => {
    const el = document.createElement('audio');
    document.body.appendChild(el);
    const pause = vi.spyOn(el, 'pause').mockImplementation(() => {});
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    signOut.mockRejectedValueOnce(new Error('offline'));

    await signOutAndClear();

    expect(pause).toHaveBeenCalled();
    expect(signOut).toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith('/login');
    vi.unstubAllGlobals();
  });
});
