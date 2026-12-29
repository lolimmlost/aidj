/**
 * Tells Lidarr about a song that was changed or deleted by hand, so it doesn't download it again.
 *
 * Lidarr may have filed a file under the wrong artist ("Gravity" by another band). Then that album is no longer
 * watched, nor the artist if nothing else of theirs is here or wanted, and Lidarr looks at the folder again.
 * It never uses Lidarr's "delete track file": that deletes the file from the disk.
 */
import { artistsMatch } from './tag-fix';
import { getArtistRecord, listArtistAlbums, listArtistsForFiles, listTrackFiles, rescanArtistFolder, setAlbumsMonitored, updateArtist } from './lidarr';

export interface LidarrFile { artistId: number; artistName: string; artistPath: string; albumId: number; fileId: number }

const plain = (s: string) => s.normalize('NFC').toLowerCase();
const lastPart = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';

/** Lidarr's record of the file, or null when it doesn't have it. `path` is from the music folder up. Ask before the file moves. */
export async function findInLidarr(path: string, artist: string): Promise<LidarrFile | null> {
  const folder = plain(path.split('/')[0]);
  const likely = (await listArtistsForFiles()).filter((a) => a.path && (plain(lastPart(a.path)) === folder || plain(a.artistName) === plain(artist)));
  for (const a of likely) {
    const file = (await listTrackFiles(a.id)).find((f) => plain(f.path.replace(/\\/g, '/')).endsWith(`/${plain(path)}`));
    if (file) return { artistId: a.id, artistName: a.artistName, artistPath: a.path!, albumId: file.albumId, fileId: file.id };
  }
  return null;
}

/** `unwanted`: the song was wrong or is deleted. Otherwise it only moved, and Lidarr should look again. Says what it did. */
export async function tellLidarr(file: LidarrFile, unwanted: boolean): Promise<string> {
  let said = `Lidarr looks at ${file.artistName} again.`;
  if (unwanted) {
    await setAlbumsMonitored([file.albumId], false);
    const albums = await listArtistAlbums(file.artistId);
    const album = albums.find((a) => a.id === file.albumId);
    // Lidarr can save an older copy over a change, so what counts is what it says now.
    if (album?.monitored) throw new Error('the album is still monitored');
    said = `Lidarr no longer looks for ${file.artistName} – ${album?.title ?? 'this album'}.`;
    const others = (await listTrackFiles(file.artistId)).some((f) => f.id !== file.fileId);
    if (!others && !albums.some((a) => a.monitored)) {
      const artist = await getArtistRecord(file.artistId);
      if (artist.monitored) {
        await updateArtist(artist, { monitored: false });
        said = `Lidarr no longer looks for ${file.artistName}.`;
      }
    }
  }
  await rescanArtistFolder(file.artistId, file.artistPath);
  return said;
}

/** Whether a song went from one artist to another, and not from "A" to "A feat. B". */
export const wasWrongArtist = (before: string, after: string) => !!before && !artistsMatch(before, after);
