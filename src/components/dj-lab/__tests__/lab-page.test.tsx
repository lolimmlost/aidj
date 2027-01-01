import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ComponentType, ReactNode } from 'react';
import { track } from '@/lib/dj-lab/__tests__/fixtures';

const lab = vi.hoisted(() => ({ snap: {} as Record<string, unknown>, crateIds: [] as (string | null)[], glass: true }));
const engine = new Proxy({} as Record<string, unknown>, { get: (t, k) => (t[k as string] ??= vi.fn()) });

vi.mock('@/components/dj-lab/useLab', () => ({
  useLabEngine: () => ({ engine, snap: lab.snap }),
  useCrate: (id: string | null) => {
    lab.crateIds.push(id);
    return { songs: [], analyses: new Map(), loading: false, scanning: false, done: 0, failed: 0, waiting: 0, tooLong: 0 };
  },
  useStarredIds: () => new Set(),
  useHydrated: () => true,
  useTicker: () => 0,
  fmtTime: String,
}));
vi.mock('@/lib/hooks/useGlassUi', () => ({ useGlassUi: () => lab.glass }));
vi.mock('@/components/dj-lab/KnownExits', () => ({ useKnownBook: () => ({ data: [] }), useKnownPair: () => undefined }));
vi.mock('@/components/ui/page-layout', () => ({ PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/dj-lab/GlassLabOverview', () => ({ GlassLabOverview: () => <div data-testid="phone" /> }));
vi.mock('@/components/dj-lab/LabTimeline', () => ({ LabTimeline: () => <div data-testid="timeline" /> }));
vi.mock('@/components/dj-lab/LabMix', () => ({ LabMix: () => null }));
vi.mock('@/components/dj-lab/LabAB', () => ({ LabAB: () => null }));
vi.mock('@/components/dj-lab/LabVotes', () => ({ LabVotes: () => null }));
vi.mock('@/components/dj-lab/RecentSets', () => ({ RecentSets: () => null }));
vi.mock('@/components/dj-lab/SetReview', () => ({ SetReview: () => null }));
vi.mock('@/lib/dj-lab/app-player', () => ({ watchAppPlayer: () => undefined }));
vi.mock('@/lib/dj-lab/stream-overlay', () => ({ watchOverlay: () => undefined, overlayUrl: vi.fn() }));
vi.mock('@/lib/dj-lab/sets', () => ({ loadSets: () => [], syncSets: vi.fn(), replayRecipe: vi.fn(), setWhen: vi.fn() }));
vi.mock('@/lib/dj-lab/crate', async (real) => ({
  ...(await real<object>()),
  listCrates: async () => [{ id: 'one', name: 'Old crate', songCount: 3 }, { id: 'two', name: 'New crate', songCount: 79 }],
  syncGridsToServer: async () => undefined,
}));

import { Route } from '@/routes/dj/lab';

const Page = (Route as unknown as { options: { component: ComponentType } }).options.component;
const analysis = track([[16, -20], [32, -8], [16, -20]]);
const live = {
  status: 'playing', setBpm: 126, mode: 'dropchain', autoLock: true, history: [], queue: [], choices: {}, pinned: [],
  now: { song: { id: 'a', title: 'Song a', artist: 'A' }, analysis, rate: 1, floorBar: 0 },
  defaults: { openerPlaysOut: false, preferFirstDrop: false, tempoDown: 4, tempoUp: 4, phoneMono: false, hard: true },
};
const show = () => render(<QueryClientProvider client={new QueryClient()}><Page /></QueryClientProvider>);

beforeEach(() => {
  localStorage.setItem('aidj:dj-lab:crate', 'one');
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
  lab.snap = live;
  lab.glass = true;
  lab.crateIds.length = 0;
});

describe('the Lab page while a set plays', () => {
  it('changes the crate without opening the settings, and the set plays on', async () => {
    show();
    const crate = screen.getByRole('combobox', { name: 'Crate' });
    expect(screen.queryByRole('spinbutton', { name: 'Set tempo (BPM)' })).toBeNull();
    fireEvent.keyDown(crate, { key: 'Enter' });
    fireEvent.keyDown(await screen.findByRole('option', { name: /New crate/ }), { key: 'Enter' });
    expect(lab.crateIds.at(-1)).toBe('two');
    for (const stops of ['stop', 'pause', 'start']) expect(engine[stops]).not.toHaveBeenCalled();
  });

  it('shows the crate once when the settings are open', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: /126 BPM/ }));
    expect(screen.getAllByRole('combobox', { name: 'Crate' })).toHaveLength(1);
  });

  it.each([true, false])('has the pads and the timeline on a wide screen (glass design: %s)', (glass) => {
    lab.glass = glass;
    show();
    const pad = screen.getByRole('button', { name: /^DROP STOP:/ });
    expect(pad).toBeTruthy();
    expect(screen.getAllByTestId('timeline')).toHaveLength(1);
    // in the glass design the phone has its own overview with the same pads
    expect(!!pad.closest('.hidden.md\\:contents')).toBe(glass);
  });

  it('has no pads before a set', () => {
    lab.snap = { ...live, status: 'idle', now: undefined };
    show();
    expect(screen.queryByRole('button', { name: /^DROP STOP:/ })).toBeNull();
  });
});
