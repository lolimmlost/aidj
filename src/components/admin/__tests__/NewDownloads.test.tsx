import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeletedSongs, NewDownloads } from '../NewDownloads';

const song = { path: '_metube/a.mp3', added: 1, title: 'Nova Kite - Glow (Official Video)', artist: 'Channel', album: '', genre: 'Music', duration: 200, search: { artist: 'Nova Kite', title: 'Glow' } };
const match = { source: 'Deezer', title: 'Glow', artist: 'Nova Kite', albumArtist: 'Nova Kite', album: 'LP', date: '2017', genre: 'Dance', duration: 200, sure: true, link: 'https://d/1' };
let on: boolean, posted: unknown[], refuse: boolean;
const show = () => render(<QueryClientProvider client={new QueryClient()}><NewDownloads /></QueryClientProvider>);
beforeEach(() => {
  on = true; posted = []; refuse = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)));
      return refuse ? Response.json({ message: 'There is a file already: x' }, { status: 409 }) : Response.json({ data: { id: 'c1', path: 'Nova Kite/LP/Glow.mp3' } });
    }
    return Response.json({ data: url.includes('/tags') ? { matches: [match], silent: [] } : { on, songs: on ? [song] : [] } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

it('saves with one tap, says where the song went, and undoes it', async () => {
  show();
  fireEvent.click(await screen.findByText('Nova Kite - Glow (Official Video)'));
  fireEvent.click(await screen.findByLabelText('Save Nova Kite – Glow from Deezer'));
  expect(await screen.findByText('Saved: Nova Kite/LP/Glow.mp3')).toBeTruthy();
  expect(posted[0]).toEqual({ do: 'save', path: song.path, title: song.title, pick: { title: 'Glow', artist: 'Nova Kite', albumArtist: 'Nova Kite', album: 'LP', date: '2017', genre: 'Dance' } });
  fireEvent.click(screen.getByText('Undo'));
  expect(await screen.findByText('Nova Kite - Glow (Official Video)')).toBeTruthy();
  expect(posted[1]).toEqual({ do: 'undo', id: 'c1', path: 'Nova Kite/LP/Glow.mp3', artist: 'Nova Kite', title: 'Glow' });
});

it('deletes after asking, and puts it back', async () => {
  show();
  fireEvent.click(await screen.findByText('Nova Kite - Glow (Official Video)'));
  fireEvent.click(screen.getByText('Delete'));
  expect(posted).toEqual([]);
  fireEvent.click(screen.getByText('Yes, delete it'));
  expect(await screen.findByText(/^Deleted\./)).toBeTruthy();
  fireEvent.click(screen.getByText('Undo'));
  await screen.findByText('New from MeTube');
  await waitFor(() => expect(posted).toEqual([{ do: 'delete', path: song.path, title: song.title }, { do: 'restore', id: 'c1' }]));
});

it('lists what was deleted', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_: string, init?: RequestInit) => {
    if (init?.method === 'POST') posted.push(JSON.parse(String(init.body)));
    return Response.json({ data: { songs: posted.length ? [] : [{ id: 'd1', path: 'A/B.mp3', at: 1 }] } });
  }));
  const { container } = render(<QueryClientProvider client={new QueryClient()}><DeletedSongs /></QueryClientProvider>);
  fireEvent.click(await screen.findByLabelText('Put back A/B.mp3'));
  await waitFor(() => expect(container.innerHTML).toBe(''));
  expect(posted).toEqual([{ do: 'restore', id: 'd1' }]);
});

it('says why it could not', async () => {
  refuse = true;
  show();
  fireEvent.click(await screen.findByText('Nova Kite - Glow (Official Video)'));
  fireEvent.click(await screen.findByText('Save what I typed'));
  expect((await screen.findByRole('alert')).textContent).toBe('There is a file already: x');
});

it('is not there without Picard', async () => {
  on = false;
  const { container } = show();
  await waitFor(() => expect(container.innerHTML).toBe(''));
});
