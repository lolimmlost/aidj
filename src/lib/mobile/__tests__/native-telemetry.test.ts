import { describe, it, expect, vi, beforeEach } from 'vitest';

const sentry = vi.hoisted(() => ({
  addBreadcrumb: vi.fn(),
  captureMessage: vi.fn(),
  setTag: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@sentry/tanstackstart-react', () => sentry);

import {
  nativeLog, nativeProblem, problemKind, isProblemDiagnostic, tagNativeSession,
  resetNativeTelemetry, MAX_ISSUES_PER_KIND,
} from '../native-telemetry';

describe('native telemetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNativeTelemetry();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('sends every event to Sentry Logs and breadcrumbs, tagged native', () => {
    nativeLog('info', 'play', { songId: 'a', skipped: undefined });
    expect(sentry.logger.info).toHaveBeenCalledWith('[NATIVE] play', { audio_engine: 'native', songId: 'a' });
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'native-audio', message: 'play' }));
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('reports problems as issues, grouped by kind and capped per kind', () => {
    for (let i = 0; i < MAX_ISSUES_PER_KIND + 2; i++) nativeProblem(`recovery: last retry at ${i}.5s`);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(MAX_ISSUES_PER_KIND);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ fingerprint: ['native-audio', 'recovery: last retry at #s'] });
    expect(sentry.logger.warn).toHaveBeenCalledTimes(MAX_ISSUES_PER_KIND + 2); // logs are not capped
    nativeProblem('play failed');
    expect(sentry.captureMessage).toHaveBeenCalledTimes(MAX_ISSUES_PER_KIND + 1);
  });

  it('includes the error message', () => {
    nativeProblem('play failed', { songId: 'a' }, new Error('boom'));
    expect(sentry.captureMessage.mock.calls[0][1].extra).toMatchObject({ songId: 'a', error: 'boom' });
  });

  it('never throws when Sentry does', () => {
    sentry.captureMessage.mockImplementationOnce(() => { throw new Error('x'); });
    sentry.logger.warn.mockImplementationOnce(() => { throw new Error('x'); });
    expect(() => nativeProblem('play failed')).not.toThrow();
    sentry.setTag.mockImplementationOnce(() => { throw new Error('x'); });
    expect(() => tagNativeSession()).not.toThrow();
  });

  it('groups messages that differ only by numbers and ids', () => {
    expect(problemKind('item failed: NSURLErrorDomain -1009 at 12.5s')).toBe('item failed: NSURLErrorDomain # at #s');
    expect(problemKind('stall on 5rZ9GMsHDgs6mUXJqKFn1B')).toBe('stall on <id>');
  });

  it('tells problem diagnostics from routine ones', () => {
    expect(isProblemDiagnostic('item failed: NSURLErrorDomain -1001')).toBe(true);
    expect(isProblemDiagnostic('recovery skipped (stall): retry budget spent; will retry when network returns or on play')).toBe(true);
    expect(isProblemDiagnostic('play: after 45s pause, rebuilding stream at 12.0s')).toBe(false);
    expect(isProblemDiagnostic('auto crossfade 9.8s → b')).toBe(false);
  });
});
