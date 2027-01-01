import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { track } from '@/lib/dj-lab/__tests__/fixtures';
import type { LabSong } from '@/lib/dj-lab/crate';
import { LabEngine, type EngineSnapshot } from '@/lib/dj-lab/engine';

vi.mock('@/components/dj-lab/KnownExits', () => ({ KnownExits: () => null, TakeLine: () => null, useKnownPair: () => undefined }));
vi.mock('@/components/dj-lab/useLab', () => ({ useStarredIds: () => new Set(), useTicker: () => undefined, fmtTime: String }));
import { LabTimeline } from '../LabTimeline';

const song = (id: string): LabSong => ({ id, title: `Song ${id}`, artist: 'A', duration: 200 });
const songs = (...ids: string[]) => ids.map(song);
const analysis = track([[16, -20], [32, -8], [16, -20]]);

/** An engine in the middle of a replay of a–j: a and b played, b on, c locked. */
function replaying(over: Partial<EngineSnapshot> = {}, skipped: string[] = []) {
  const engine = new LabEngine();
  const inside = engine as unknown as { snap: EngineSnapshot; replayQueue: { song: LabSong }[]; skipped: Set<string> };
  inside.snap = {
    ...inside.snap,
    status: 'playing',
    autoLock: true,
    now: { song: song('b'), analysis, rate: 1, floorBar: 0 },
    next: { song: song('c'), state: 'loading', notes: [] },
    history: songs('a', 'b').map((s) => ({ song: s, at: 0 })),
    queue: [],
    replay: { name: 'a set', songIds: [] },
    ...over,
  };
  inside.replayQueue = songs('b', 'c', 'd', 'e', 'd', 'f', 'g', 'h', 'i', 'j').map((s) => ({ song: s }));
  inside.skipped = new Set(skipped);
  return engine;
}
const ahead = (e: LabEngine) => e.replayAhead().map((s) => s.id).join('');
const lanes = (e: LabEngine) => {
  render(<QueryClientProvider client={new QueryClient()}><LabTimeline engine={e} snap={e.getSnapshot()} /></QueryClientProvider>);
  return screen.getAllByText(/^[ABQR] · Song/).map((x) => x.textContent?.replace(' · Song ', ''));
};

beforeEach(() => void (Element.prototype.scrollTo ??= () => undefined));

describe('a replay on the timeline', () => {
  it('knows what is still to come, each song once, as auto-lock takes them', () => {
    expect(ahead(replaying())).toBe('defghij');
    expect(ahead(replaying({ queue: songs('e') }, ['f']))).toBe('dghij');
  });

  it('has nothing to come without a replay, or with auto-lock off', () => {
    expect(ahead(replaying({ replay: undefined }))).toBe('');
    expect(ahead(replaying({ autoLock: false }))).toBe('');
  });

  it('shows them after the next song and counts the rest', () => {
    expect(lanes(replaying())).toEqual(['Ab', 'Bc', 'Rd', 'Re', 'Rf', 'Rg', 'Rh', 'Ri']);
    expect(screen.getByText('+1 MORE')).toBeTruthy();
  });

  it('puts your queue first', () => {
    expect(lanes(replaying({ queue: songs('x', 'e') })).slice(2, 5)).toEqual(['Qx', 'Qe', 'Rd']);
  });

  it('zooms with ctrl and the wheel, and can still be scrolled at the limit', () => {
    lanes(replaying());
    const strip = screen.getByLabelText(/^Timeline:/);
    const width = () => parseFloat((strip.firstElementChild as HTMLElement).style.width);
    const before = width();
    fireEvent.wheel(strip, { deltaY: -100 });
    expect(width()).toBe(before);
    for (let i = 0; i < 12; i++) fireEvent.wheel(strip, { deltaY: -100, ctrlKey: true });
    expect(width()).toBeCloseTo((before / 3.2) * 12);
    fireEvent.click(screen.getByRole('button', { name: 'Follow the playhead again' }));
    strip.scrollLeft = 900;
    fireEvent.scroll(strip);
    expect(screen.getByRole('button', { name: 'Follow the playhead again' })).toBeTruthy();
  });
});
