import { describe, it, expect, vi, afterEach } from 'vitest';
import { useAudioStore } from '../audio';

describe('AI DJ logging', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says why the AI DJ added nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    useAudioStore.setState({ aiDJEnabled: false, aiDJIsLoading: false });
    await useAudioStore.getState().monitorQueueForAIDJ({ minAhead: 8 });
    expect(log).toHaveBeenCalledWith('[AI DJ] skipped', expect.objectContaining({ reason: 'off', minAhead: 8 }));
  });
});
