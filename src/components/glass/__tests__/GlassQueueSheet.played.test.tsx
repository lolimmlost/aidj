import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { GlassQueueSheet, type GlassQueueSheetProps } from '../GlassQueueSheet';
import type { Song } from '@/lib/types/song';

vi.mock('@/lib/auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
vi.mock('@/components/glass/beat-sync', () => ({ useBeat: () => null }));
vi.mock('@/components/ai-dj-toggle', () => ({ AIDJToggle: () => null }));
vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ feedback: {}, liked: [] }), { status: 200 })));

const song = (i: number): Song => ({ id: `s${i}`, title: `Song ${i}`, name: `Song ${i}`, artist: `Artist ${i}`, url: '', duration: 200 }) as Song;

function renderSheet(over: Partial<GlassQueueSheetProps> = {}) {
  const props: GlassQueueSheetProps = {
    open: true,
    onOpenChange: () => {},
    currentSong: song(100),
    played: [song(1), song(2), song(3)],
    upcoming: [song(101)],
    currentSongIndex: 3,
    sensors: [],
    onDragEnd: () => {},
    onPlay: vi.fn(),
    onRemove: () => {},
    aiIds: new Set(['s2']),
    autoplayIds: new Set(),
    userIds: {},
    radio: false,
    reasons: {},
    getFeedback: () => null,
    onFeedback: vi.fn(),
    onSkipAutoplay: () => {},
    onClear: () => {},
    undoRemainingMs: null,
    onUndoClear: () => {},
    isShuffled: false,
    onToggleShuffle: () => {},
    onMoreLikeThis: () => {},
    onSave: () => {},
    ...over,
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <GlassQueueSheet {...props} />
    </QueryClientProvider>,
  );
  return props;
}

describe('GlassQueueSheet: played songs', () => {
  afterEach(cleanup);

  it('lists played songs above Up next; tapping one plays it again at its queue index', () => {
    const props = renderSheet();
    const played = screen.getByRole('region', { name: 'Played' });
    expect(within(played).getByText('PLAYED · 3')).toBeTruthy();
    fireEvent.click(within(played).getByRole('button', { name: /Play Song 2 by Artist 2 again/ }));
    expect(props.onPlay).toHaveBeenCalledWith(1);
  });

  it('only AI DJ / Autoplay picks get thumbs; every played song gets ⋯', () => {
    const props = renderSheet();
    const played = screen.getByRole('region', { name: 'Played' });
    expect(within(played).getAllByRole('button', { name: 'Good pick' })).toHaveLength(1);
    fireEvent.click(within(played).getByRole('button', { name: 'Bad suggestion' }));
    expect(props.onFeedback).toHaveBeenCalledWith('s2', 'Song 2', 'Artist 2', 'thumbs_down');
    expect(within(played).getAllByRole('button', { name: /^More for / })).toHaveLength(3);
  });

  it('shows the latest 50 and offers the rest', () => {
    renderSheet({ played: Array.from({ length: 70 }, (_, i) => song(i)), currentSongIndex: 70 });
    const played = screen.getByRole('region', { name: 'Played' });
    expect(within(played).getAllByRole('button', { name: /again/ })).toHaveLength(50);
    fireEvent.click(within(played).getByRole('button', { name: 'Show earlier (20)' }));
    expect(within(played).getAllByRole('button', { name: /again/ })).toHaveLength(70);
  });

  it('no Played section at the start of a session', () => {
    renderSheet({ played: [], currentSongIndex: 0 });
    expect(screen.queryByRole('region', { name: 'Played' })).toBeNull();
  });
});
