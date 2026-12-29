import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ artists: vi.fn(), files: vi.fn(), albums: vi.fn(), record: vi.fn(), monitor: vi.fn(), update: vi.fn(), rescan: vi.fn() }));
vi.mock('../lidarr', () => ({ listArtistsForFiles: m.artists, listTrackFiles: m.files, listArtistAlbums: m.albums, getArtistRecord: m.record, setAlbumsMonitored: m.monitor, updateArtist: m.update, rescanArtistFolder: m.rescan }));
import { findInLidarr, tellLidarr, wasWrongArtist } from '../lidarr-correct';

const file = { artistId: 1, artistName: 'Wrong Band', artistPath: '/music/Wrong Band', albumId: 7, fileId: 70 };
beforeEach(() => {
  vi.resetAllMocks();
  m.artists.mockResolvedValue([{ id: 2, artistName: 'Other', path: '/music/Other' }, { id: 1, artistName: 'Wrong Band', path: '/music/Wrong Band/' }]);
  m.files.mockResolvedValue([{ id: 71, albumId: 7, path: '/music/Wrong Band/Old/My Glow.mp3' }, { id: 70, albumId: 7, path: '/music/Wrong Band/Old/Glow.mp3' }]);
  m.albums.mockResolvedValue([{ id: 7, title: 'Old', monitored: false }]);
  m.record.mockResolvedValue({ id: 1, monitored: true });
});

it('finds the file by its place, asking only about the artist it lies under', async () => {
  expect(await findInLidarr('Wrong Band/Old/Glow.mp3', 'Wrong Band')).toEqual({ ...file, artistPath: '/music/Wrong Band/' });
  expect(m.files.mock.calls).toEqual([[1]]);
  expect(await findInLidarr('Wrong Band/Old/Gone.mp3', 'Wrong Band')).toBeNull();
});

it('stops the album, and keeps an artist with other files', async () => {
  expect(await tellLidarr(file, true)).toBe('Lidarr no longer looks for Wrong Band – Old.');
  expect(m.monitor).toHaveBeenCalledWith([7], false);
  expect(m.update).not.toHaveBeenCalled();
  expect(m.rescan).toHaveBeenCalledWith(1, '/music/Wrong Band');
});

it('stops the artist only when nothing else of theirs is here or wanted', async () => {
  m.files.mockResolvedValue([{ id: 70, albumId: 7, path: 'x' }]);
  m.albums.mockResolvedValue([{ id: 7, title: 'Old', monitored: false }, { id: 8, title: 'Wanted', monitored: true }]);
  await tellLidarr(file, true);
  expect(m.update).not.toHaveBeenCalled();
  m.albums.mockResolvedValue([{ id: 7, title: 'Old', monitored: false }]);
  expect(await tellLidarr(file, true)).toBe('Lidarr no longer looks for Wrong Band.');
  expect(m.update).toHaveBeenCalledWith({ id: 1, monitored: true }, { monitored: false });
});

it("doesn't say it worked when Lidarr put the album back", async () => {
  m.albums.mockResolvedValue([{ id: 7, title: 'Old', monitored: true }]);
  await expect(tellLidarr(file, true)).rejects.toThrow('still monitored');
});

it('only has Lidarr look again when a right song moved', async () => {
  await tellLidarr(file, false);
  expect(m.monitor).not.toHaveBeenCalled();
  expect(m.rescan).toHaveBeenCalledTimes(1);
});

it('knows a wrong artist from a fuller credit', () => {
  expect(wasWrongArtist('Wrong Band', 'Nova Kite')).toBe(true);
  expect(wasWrongArtist('Nova Kite', 'Nova Kite feat. Guest')).toBe(false);
  expect(wasWrongArtist('Nova Kite & Guest', 'Nova Kite')).toBe(false);
  expect(wasWrongArtist('', 'Nova Kite')).toBe(false);
});
