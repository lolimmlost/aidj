/** More like this for a song that came in today: AudioMuse doesn't know it, Last.fm refuses, and its genre is "Music". */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';

vi.mock('../../db', () => ({ db: {} }));
vi.mock('@/lib/config/config', () => ({ getConfigAsync: async () => ({}) }));
vi.mock('@/lib/config/features', () => ({ getFeatureFlags: () => ({ aurralRecommendations: { enabled: false } }) }));
vi.mock('../navidrome', () => ({ search: vi.fn(), getRandomSongs: vi.fn(), getSongsByIds: vi.fn() }));
vi.mock('../audiomuse', async (real) => ({
  ...(await real<typeof import('../audiomuse')>()),
  isAudioMuseConfigured: () => true,
  getSonicNeighbours: vi.fn(),
  getSonicArtists: vi.fn(async () => []),
}));

import { getSonicArtists, getSonicNeighbours } from '../audiomuse';
import { gatherCandidates } from '../blended-recommendation-scorer';
import { getRandomSongs, getSongsByIds, search } from '../navidrome';

const song = (id: string, artist: string, genre = 'Music') => ({ id, title: `Song ${id}`, name: `Song ${id}`, artist, genre, duration: 200, url: `/${id}` }) as unknown as Song;
const library = [song('new', 'Nova Kite, lumen'), song('s1', 'Otto, lumen'), song('f1', 'Nova Kite'), song('r1', 'Jessy (Nova Kite Remix)')];
const near = (itemId: string, distance: number) => ({ itemId, title: itemId, artist: 'N', distance });
const seed = { id: 'new', artist: 'Nova Kite, lumen', title: 'Song new', genre: 'Music' };

beforeEach(() => {
  vi.mocked(search).mockImplementation(async (q: string) => library.filter((s) => (s.artist ?? '').toLowerCase().includes(q.toLowerCase())));
  vi.mocked(getRandomSongs).mockResolvedValue([song('x1', 'Anyone'), song('x2', 'Anybody', 'People & Blogs')]);
  vi.mocked(getSongsByIds).mockImplementation(async (ids: string[]) => ids.map((id) => song(id, `Artist of ${id}`)));
  vi.mocked(getSonicNeighbours).mockImplementation(async ({ id }) => (id === 's1' ? [near('a', 0.05), near('b', 0.03)] : id === 'f1' ? [near('a', 0.02), near('new', 0.01)] : []));
});

describe('a song AudioMuse has not analysed', () => {
  it("goes by what sounds like its artists' other songs, not by the label YouTube gives", async () => {
    const { candidates } = await gatherCandidates(seed, {} as never);
    const of = (source: string) => [...candidates].filter(([, c]) => c.sources.some((s) => s.source === source)).map(([id]) => id);
    expect(of('sonic')).toEqual(['a', 'b']);
    expect(candidates.get('a')!.sources[0]).toMatchObject({ weight: 0.8, matchScore: 1 }); // the closer of the two
    expect(of('same_artist').sort()).toEqual(['f1', 's1']);
    expect(of('genre')).toEqual([]);
    expect(vi.mocked(getSonicArtists).mock.calls.map(([name]) => name)).toEqual(['Nova Kite, lumen', 'Nova Kite', 'lumen']);
  });

  it('a real genre still counts', async () => {
    vi.mocked(getRandomSongs).mockResolvedValue([song('h1', 'Anyone', 'House'), song('x1', 'Anybody')]);
    const { candidates } = await gatherCandidates({ ...seed, genre: 'House' }, {} as never);
    expect(candidates.has('h1')).toBe(true);
    expect(candidates.has('x1')).toBe(false);
  });

  it('a song it knows is asked for itself only', async () => {
    vi.mocked(getSonicNeighbours).mockResolvedValue([near('a', 0.02)]);
    vi.mocked(getSonicNeighbours).mockClear();
    const { candidates } = await gatherCandidates(seed, {} as never);
    expect(getSonicNeighbours).toHaveBeenCalledTimes(1);
    expect(candidates.get('a')!.sources[0].weight).toBe(1);
  });
});
