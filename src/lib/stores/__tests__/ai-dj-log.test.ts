import { describe, it, expect, vi, afterEach } from 'vitest';
import { useAudioStore } from '../audio';
import { aiDJLog, resetAIDJLog } from '../ai-dj-log';

describe('AI DJ logging', () => {
  afterEach(() => { vi.restoreAllMocks(); resetAIDJLog(); });

  it('says why the AI DJ added nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    useAudioStore.setState({ aiDJEnabled: false, aiDJIsLoading: false });
    await useAudioStore.getState().monitorQueueForAIDJ({ minAhead: 8 });
    expect(log).toHaveBeenCalledWith('[AI DJ] skipped', expect.objectContaining({ reason: 'off', minAhead: 8 }));
  });

  it('logs a repeated "nothing to do" once, but every change and every addition', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (let i = 0; i < 5; i++) aiDJLog('info', 'waiting', { played: 1, ahead: 5 });
    aiDJLog('info', 'waiting', { played: 2, ahead: 4 });
    aiDJLog('info', 'added', { count: 1 });
    aiDJLog('info', 'added', { count: 1 });
    expect(log.mock.calls.map((c) => c[0])).toEqual(['[AI DJ] waiting', '[AI DJ] waiting', '[AI DJ] added', '[AI DJ] added']);
  });
});
