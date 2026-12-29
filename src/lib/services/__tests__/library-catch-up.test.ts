import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ order: [] as string[], running: [] as boolean[], trigger: vi.fn(), refresh: vi.fn() }));
vi.mock('../audiomuse', () => ({ refreshAudioMuse: m.refresh }));
vi.mock('../library-reconciliation', () => ({ getReconciliationManager: () => ({ getStatus: () => ({ isRunning: m.running.shift() ?? false }), triggerNow: m.trigger }) }));
import { catchUp } from '../library-catch-up';

const scan = async () => { m.order.push('scan'); };
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  m.order = []; m.running = [];
  m.trigger.mockImplementation(async () => { m.order.push('reconcile'); });
  m.refresh.mockImplementation(async () => { m.order.push('audiomuse'); return 'started'; });
});

it('reconciles, then tells AudioMuse, each after a finished scan', async () => {
  m.running = [true, true];
  await catchUp(scan, 0);
  expect(m.order).toEqual(['scan', 'reconcile', 'scan', 'audiomuse']);
});

it('tells AudioMuse also when the reconciliation fails, and never throws', async () => {
  m.trigger.mockRejectedValue(new Error('Not initialized'));
  m.refresh.mockRejectedValue(new Error('down'));
  await catchUp(scan, 0);
  expect(m.refresh).toHaveBeenCalledTimes(1);
});
