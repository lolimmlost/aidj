import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistImportDialog } from '../playlist-import-dialog';

/** An import of six songs, four of them to review with two candidates each. */
const song = (n: number, status: 'matched' | 'pending_review' | 'no_match') => ({
  originalSong: { title: `Wanted ${n}`, artist: `Artist ${n}`, album: `Album ${n}` },
  status,
  matches: status === 'pending_review' ? [0, 1].map((i) => ({ platform: 'navidrome', platformId: `s${n}-${i}`, title: `Candidate ${n}.${i}`, artist: `Artist ${n}`, confidence: 'low', matchScore: 60 - i, matchReason: '' })) : [],
});
const matchResults = [song(1, 'matched'), song(2, 'pending_review'), song(3, 'pending_review'), song(4, 'pending_review'), song(5, 'pending_review'), song(6, 'no_match')];
let sent: { matchResults: { status: string; originalSong: { title: string }; selectedMatch?: { platformId: string } }[] }[] = [];
let refuse = false;

function Page() {
  const [open, setOpen] = useState(true);
  return <PlaylistImportDialog open={open} onOpenChange={setOpen} />;
}

/** Up to the "Review" button of the matching step. */
async function toReview() {
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Page /></QueryClientProvider>);
  const file = new File(['title,artist\nWanted 1,Artist 1\n'], 'list.csv', { type: 'text/csv' });
  file.text = async () => 'title,artist\nWanted 1,Artist 1\n';
  await user.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, file);
  await user.click(await screen.findByRole('button', { name: /match songs/i }));
  await user.click(await screen.findByRole('button', { name: /^review$/i }, { timeout: 5000 }));
  await screen.findByRole('dialog', { name: /review song matches/i });
  return { user };
}

beforeEach(() => {
  sent = [];
  refuse = false;
  // a phone, where dialogs are bottom sheets
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const json = (data: unknown, status = 200) => new Response(JSON.stringify({ data }), { status });
    if (!String(url).includes('/api/playlists/import')) return json({});
    if (init?.method === 'POST') return json({ importJobId: 'job1', status: 'processing', totalSongs: 6, playlistName: 'Test' }, 202);
    if (init?.method === 'PUT' && refuse) return new Response('{}', { status: 502 });
    if (init?.method === 'PUT') { sent.push(JSON.parse(String(init.body))); return json({ songsAdded: sent.at(-1)!.matchResults.length }); }
    return json({ importJob: { id: 'job1', playlistName: 'Test', status: 'completed', totalSongs: 6, createdPlaylistId: 'p1', matchResults } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const sheet = () => screen.queryByRole('dialog', { name: /review song matches/i });
const shows = (title: string) => waitFor(() => expect(within(sheet()!).queryByText(title)).not.toBeNull());
const ids = () => sent.map((b) => b.matchResults.map((m) => m.selectedMatch?.platformId));

describe('reviewing the matches of an import, on a phone', () => {
  it('goes from song to song by itself, one tap each, and stays open', async () => {
    const { user } = await toReview();
    for (const n of [2, 3, 4, 5]) {
      await shows(`Wanted ${n}`);
      // nothing is chosen before you do
      expect(within(sheet()!).queryAllByRole('button', { pressed: true })).toHaveLength(0);
      await user.click(within(sheet()!).getByText(n === 4 ? /none of these/i : `Candidate ${n}.1`));
      expect(sheet()).not.toBeNull();
    }
    expect(sent).toHaveLength(0);
    await user.click(await screen.findByRole('button', { name: 'Add 3 songs to the playlist' }));
    await waitFor(() => expect(sheet()).toBeNull());
    expect(ids()).toEqual([['s2-1', 's3-1', 's5-1']]);
    // on to the result: four of six are in, two can be downloaded, both ticked
    await screen.findByText('4 of 6 songs added');
    expect(screen.queryByRole('button', { name: /close match/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Download missing' }));
    await screen.findByText('2 of 2 selected');
  }, 20000);

  it('keeps what you picked when it is closed, and goes on with the rest', async () => {
    const { user } = await toReview();
    await user.click(within(sheet()!).getByText('Candidate 2.0'));
    await shows('Wanted 3');
    await user.click(within(sheet()!).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await waitFor(() => expect(ids()).toEqual([['s2-0']]));
    // still the matching step, with three left
    const review = await screen.findByRole('button', { name: /^review$/i });
    expect(review.parentElement?.textContent).toContain('3');
    await user.click(review);
    await shows('Wanted 3');
    expect(within(sheet()!).queryByText('Song 1 of 3')).not.toBeNull();
    await user.click(within(sheet()!).getByText('Candidate 3.0'));
    await shows('Wanted 4');
    await user.click(screen.getByRole('button', { name: 'Save and finish later' }));
    await waitFor(() => expect(ids()).toEqual([['s2-0'], ['s3-0']]));
    // what nobody has looked at may be in the library: offered for download, but not ticked
    await user.click(screen.getByRole('button', { name: /^next$/i }));
    await screen.findByRole('button', { name: 'Review 2 close matches' });
    await user.click(screen.getByRole('button', { name: 'Download missing' }));
    await screen.findByText('1 of 3 selected');
    expect(screen.getAllByText(/not reviewed yet/)).toHaveLength(2);
  }, 20000);

  it('lets you go back and choose another one', async () => {
    const { user } = await toReview();
    await user.click(within(sheet()!).getByText('Candidate 2.0'));
    await shows('Wanted 3');
    await user.click(screen.getByRole('button', { name: 'Previous song' }));
    await shows('Wanted 2');
    expect(within(sheet()!).getByRole('button', { pressed: true }).textContent).toContain('Candidate 2.0');
    await user.click(within(sheet()!).getByText('Candidate 2.1'));
    await shows('Wanted 3');
    await user.click(screen.getByRole('button', { name: 'Save and finish later' }));
    await waitFor(() => expect(ids()).toEqual([['s2-1']]));
  }, 20000);

  it("doesn't lose your picks when they can't be saved", async () => {
    const { user } = await toReview();
    await user.click(within(sheet()!).getByText('Candidate 2.0'));
    await shows('Wanted 3');
    refuse = true;
    await user.click(within(sheet()!).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await waitFor(() => expect(sheet()).toBeNull());
    refuse = false;
    await user.click(await screen.findByRole('button', { name: /^review$/i }));
    await user.click(await screen.findByRole('button', { name: 'Save and finish later' }));
    await waitFor(() => expect(ids()).toEqual([['s2-0']]));
  }, 20000);
});
