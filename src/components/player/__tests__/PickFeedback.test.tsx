import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAudioStore } from '@/lib/stores/audio';
import { PickFeedback } from '../PickFeedback';

vi.mock('@/lib/auth/auth-client', () => ({ default: { useSession: () => ({ data: { user: { id: 'u1' } } }) } }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const song = { id: 's1', title: 'alone with you', artist: 'LONOWN' };
const renderIt = (onSkip?: () => void) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PickFeedback song={song} onSkip={onSkip} />
    </QueryClientProvider>,
  );

describe('PickFeedback', () => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    init?.method === 'POST' ? new Response('{}', { status: 200 }) : new Response(JSON.stringify({ feedback: {}, liked: [] }), { status: 200 }),
  );
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useAudioStore.setState({ aiQueuedSongIds: new Set(), autoplayQueuedSongIds: new Set() });
  });

  it('stays hidden on a song you chose yourself', () => {
    useAudioStore.setState({ aiQueuedSongIds: new Set(), autoplayQueuedSongIds: new Set() });
    renderIt();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('on an AI DJ pick, 👍 records a good pick without skipping', async () => {
    useAudioStore.setState({ aiQueuedSongIds: new Set(['s1']) });
    const skip = vi.fn();
    renderIt(skip);
    expect(screen.getByRole('group', { name: 'Rate this AI DJ pick' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Good pick' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(true));
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({ songId: 's1', feedbackType: 'thumbs_up', source: 'ai_dj' });
    expect(skip).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Good pick' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('on an Autoplay pick, 👎 records a bad pick and skips it', async () => {
    useAudioStore.setState({ autoplayQueuedSongIds: new Set(['s1']) });
    const skip = vi.fn();
    renderIt(skip);
    fireEvent.click(screen.getByRole('button', { name: 'Bad pick, skip it' }));
    expect(skip).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(true));
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({ feedbackType: 'thumbs_down', source: 'autoplay' });
  });
});
