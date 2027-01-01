import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { track } from '@/lib/dj-lab/__tests__/fixtures';
import type { LabSong } from '@/lib/dj-lab/crate';
import type { EngineSnapshot, LabEngine } from '@/lib/dj-lab/engine';

const lab = vi.hoisted(() => ({ search: vi.fn(), analyse: vi.fn(), cached: vi.fn(), phone: false }));
vi.mock('@/lib/dj-lab/crate', async (real) => ({
  ...(await real<object>()),
  searchLibrary: lab.search,
  analyseSong: lab.analyse,
  getCachedAnalysis: lab.cached,
  isPhone: () => lab.phone,
}));

import { AddSong } from '../AddSong';
import { useQueuePool } from '../useLab';

const song = (id: string): LabSong => ({ id, title: `Song ${id}`, artist: 'A', duration: 200 });
const analysis = track([[16, -20], [32, -8], [16, -20]]);
const snap = (over: object = {}) =>
  ({ status: 'playing', now: { song: song('now') }, next: { song: song('next'), state: 'locked' }, queue: [song('queued')], history: [{ song: song('old') }, { song: song('now') }], ...over }) as unknown as EngineSnapshot;
const engine = { enqueue: vi.fn(), lock: vi.fn() };
const show = (s = snap()) => {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AddSong engine={engine as unknown as LabEngine} snap={s} /></QueryClientProvider>);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search all songs' }), { target: { value: ' song ' } });
};
const off = (name: string) => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled;

beforeEach(() => {
  vi.clearAllMocks();
  lab.phone = false;
  lab.search.mockResolvedValue(['new', 'now', 'next', 'queued', 'old'].map(song));
  lab.analyse.mockResolvedValue(analysis);
  lab.cached.mockResolvedValue(null);
});

describe('adding a song from outside the crate', () => {
  it('queues or locks what the library has', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Queue Song new' }));
    expect(lab.search).toHaveBeenCalledExactlyOnceWith('song');
    expect(engine.enqueue).toHaveBeenCalledWith([song('new')]);
    fireEvent.click(screen.getByRole('button', { name: 'Lock Song new' }));
    expect(engine.lock).toHaveBeenCalledWith(song('new'));
  });

  it('offers nothing the engine would drop', async () => {
    show();
    await screen.findByText('Song new');
    for (const id of ['now', 'next', 'queued', 'old']) expect(off(`Queue Song ${id}`)).toBe(true);
    expect(off('Lock Song now')).toBe(true);
    expect(off('Lock Song old')).toBe(false);
  });

  it('can still queue, not lock, once the mix has started', async () => {
    show(snap({ next: { song: song('next'), state: 'mixing' } }));
    await screen.findByText('Song new');
    expect(off('Lock Song new')).toBe(true);
    expect(off('Queue Song new')).toBe(false);
  });

  it('says so when the search fails', async () => {
    lab.search.mockRejectedValue(new Error('search3: 502'));
    show();
    expect(await screen.findByText(/search3: 502/)).toBeTruthy();
  });
});

describe('the queue knows songs from outside the crate', () => {
  const pool = [{ song: song('queued'), analysis }];

  it('analyses only those, and not next to a lock', async () => {
    const queue = [song('queued'), song('new')];
    const loading = snap({ queue, next: { song: song('next'), state: 'loading' } });
    const ready = snap({ queue });
    const h = renderHook(({ s }) => useQueuePool(pool, s), { initialProps: { s: loading } });
    expect(lab.analyse).not.toHaveBeenCalled();
    h.rerender({ s: ready });
    await waitFor(() => expect(h.result.current.map((p) => p.song.id)).toEqual(['queued', 'new']));
    expect(lab.analyse).toHaveBeenCalledTimes(1);
  });

  it('never decodes one on a phone, and a song that fails is tried once', async () => {
    lab.phone = true;
    const s = snap({ queue: [song('new')] });
    const h = renderHook(() => useQueuePool(pool, s));
    await waitFor(() => expect(lab.cached).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    h.rerender();
    expect(lab.cached).toHaveBeenCalledTimes(1);
    expect(lab.analyse).not.toHaveBeenCalled();
    expect(h.result.current).toBe(pool);
  });
});
