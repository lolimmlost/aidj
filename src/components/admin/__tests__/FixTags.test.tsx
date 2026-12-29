import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixTags } from '../FixTags';

const song = { id: 's1', title: 'Glow', artist: 'Wrong Band', album: 'Old', genre: 'Rock', duration: 274, search: { artist: 'Wrong Band', title: 'Glow' }, problems: [] };
const right = { source: 'MusicBrainz', title: 'Glow', artist: 'Nova Kite', albumArtist: 'Nova Kite', album: 'Glow', date: '2017-01-13', genre: 'house', duration: 273, sure: true, recordingId: 'rec', releaseId: 'rel', link: 'https://mb/1' };
let posted: unknown, silent: string[], direct = false;
beforeEach(() => {
  posted = undefined; silent = ['MusicBrainz'];
  localStorage.clear();
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posted = JSON.parse(String(init.body)); if (direct) return Response.json({ data: { id: 'c1', path: 'Nova Kite/Glow/Glow.mp3', lidarr: 'Told.' } }); return new Response('zz', { headers: { 'X-Songs-Gone': '0' } }); }
    const p = new URLSearchParams(url.split('?')[1]);
    if (!p.get('title')) return Response.json({ data: { songs: [song], picard: direct } });
    return Response.json({ data: { matches: p.get('artist') === 'Nova Kite' ? [right] : [], silent: p.get('artist') === 'Nova Kite' ? [] : silent } });
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FixTags /></QueryClientProvider>);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('looks for another artist, picks the song and makes the file', async () => {
  fireEvent.click(await screen.findByText('Wrong Band – Glow'));
  expect((await screen.findByRole('alert')).textContent).toContain("MusicBrainz didn't answer");
  fireEvent.change(screen.getByLabelText('Artist to look for'), { target: { value: 'Nova Kite' } });
  fireEvent.click(screen.getByText('Look again'));
  fireEvent.click(await screen.findByLabelText('Pick Nova Kite – Glow from MusicBrainz'));
  expect(screen.getByText('1 song picked')).toBeTruthy();
  expect(screen.getByText('Becomes: Nova Kite – Glow (MusicBrainz)')).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/Your music folder/), { target: { value: '/Volumes/music' } });
  fireEvent.click(screen.getByText('Get the Picard file'));
  await screen.findByText(/The file is in your downloads/);
  expect(posted).toEqual({ root: '/Volumes/music', picks: [{ songId: 's1', title: 'Glow', artist: 'Nova Kite', albumArtist: 'Nova Kite', album: 'Glow', date: '2017-01-13', genre: 'house', recordingId: 'rec', releaseId: 'rel' }] });
  expect(localStorage.getItem('aidj-picard-music-folder')).toBe('/Volumes/music');
});

it('a second tap takes the pick back', async () => {
  fireEvent.click(await screen.findByText('Wrong Band – Glow'));
  fireEvent.change(screen.getByLabelText('Artist to look for'), { target: { value: 'Nova Kite' } });
  fireEvent.click(screen.getByText('Look again'));
  fireEvent.click(await screen.findByLabelText(/^Pick Nova Kite/));
  fireEvent.click(screen.getByLabelText(/^Picked Nova Kite/));
  await waitFor(() => expect(screen.getByText('0 songs picked')).toBeTruthy());
  expect((screen.getByText('Get the Picard file') as HTMLButtonElement).disabled).toBe(true);
});

it('takes what was typed, for a song nobody lists', async () => {
  fireEvent.click(await screen.findByText('Wrong Band – Glow'));
  fireEvent.change(screen.getByLabelText('Artist to look for'), { target: { value: 'Tiny Act' } });
  fireEvent.click(screen.getByText('Use what I typed'));
  expect(screen.getByText('Becomes: Tiny Act – Glow (you)')).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/Your music folder/), { target: { value: '/m' } });
  fireEvent.click(screen.getByText('Get the Picard file'));
  await waitFor(() => expect(posted).toMatchObject({ picks: [{ songId: 's1', title: 'Glow', artist: 'Tiny Act' }] }));
});

describe('with Picard connected', () => {
  beforeAll(() => { direct = true; });
  afterAll(() => { direct = false; });
  it('saves what was typed right away, with the other tags as they were', async () => {
    fireEvent.click(await screen.findByText('Wrong Band – Glow'));
    expect(screen.queryByText('Get the Picard file')).toBeNull();
    fireEvent.change(screen.getByLabelText('Artist to look for'), { target: { value: 'Nova Kite' } });
    fireEvent.click(screen.getByLabelText(/Move to the right folder/));
    fireEvent.click(screen.getByText('Save what I typed'));
    expect(await screen.findByText('Saved: Nova Kite/Glow/Glow.mp3')).toBeTruthy();
    expect(screen.getByText('Told.')).toBeTruthy();
    expect(posted).toMatchObject({ do: 'change', songId: 's1', move: true, lidarr: true, pick: { artist: 'Nova Kite', title: 'Glow', album: 'Old', genre: 'Rock' } });
  });
});
