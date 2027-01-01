// @vitest-environment jsdom
/** A second tab of the app while a DJ Lab set plays in the first: the first one must live on. */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: null }) } }));

import { claimAudio, releaseAudio } from '@/lib/utils/audio-owner';
import { isReleasedCopy, resetReleasedCopy } from '@/lib/services/replaced-copy';
import { useAudioStore } from '@/lib/stores/audio';
import { handleIncomingMessage } from '../usePlaybackSync';

const replaced = () => handleIncomingMessage({ type: 'replaced', byPage: 'newer1' }, 'this-device');

afterEach(() => {
  releaseAudio();
  resetReleasedCopy();
});

describe('a newer tab opened', () => {
  it('keeps a tab with a Lab set: its sound is in neither the store nor an <audio>', () => {
    useAudioStore.setState({ isPlaying: false });
    claimAudio('lab');
    replaced();
    expect(isReleasedCopy()).toBe(false);
  });

  it('still lets go of a tab where nothing plays', () => {
    useAudioStore.setState({ isPlaying: false });
    replaced();
    expect(isReleasedCopy()).toBe(true);
  });
});
