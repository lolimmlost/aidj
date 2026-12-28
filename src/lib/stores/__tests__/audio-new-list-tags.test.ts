import { beforeEach, describe, expect, it } from 'vitest';
import type { Song } from '@/lib/types/song';
import { toSyncSong } from '@/lib/types/sync';
import { useAudioStore } from '../audio';

// Who added a song is kept per song id. A list you start has none of the AI DJ's picks, also when
// it happens to have a song the AI DJ picked before: skipping that one counted as a thumbs-down.

const song = (id: string): Song => ({ id, name: id, title: id, artist: 'A', albumId: 'al', duration: 200, track: 1, url: `/s/${id}` }) as Song;
const st = () => useAudioStore.getState();
const list = () => ['x', 'pick', 'y'].map(song);
const tags = () => ({ ai: [...st().aiQueuedSongIds], drip: [...st().aiDripSongIds], autoplay: [...st().autoplayQueuedSongIds], yours: Object.keys(st().userQueuedSongIds) });

beforeEach(() => {
  st().setPlaylist(['a', 'pick', 'auto', 'mine'].map(song));
  useAudioStore.setState({
    aiDJEnabled: false, remoteDevice: null, isPlaying: false, isShuffled: false,
    aiQueuedSongIds: new Set(['pick']), aiDripSongIds: new Set(['pick']), autoplayQueuedSongIds: new Set(['auto']), userQueuedSongIds: { mine: 'next' },
  });
});

describe('a new list starts without the tags of the one before', () => {
  it.each<[string, () => void]>([
    ['setPlaylist', () => st().setPlaylist(list())],
    ['playSong', () => st().playSong('x', list())],
    ['playShuffled', () => st().playShuffled(list())],
    ['addPlaylist', () => st().addPlaylist(list())],
    ['addPlaylistToQueue, replacing', () => st().addPlaylistToQueue(list(), true)],
    ['clearPlaylist', () => st().clearPlaylist()],
  ])('%s', (_name, start) => {
    start();
    expect(tags()).toEqual({ ai: [], drip: [], autoplay: [], yours: [] });
  });

  it('playNow with nothing queued only tags that song, as yours', () => {
    useAudioStore.setState({ playlist: [], currentSongIndex: -1 });
    st().playNow('pick', song('pick'));
    expect(tags()).toEqual({ ai: [], drip: [], autoplay: [], yours: ['pick'] });
  });

  it('a queue from another device keeps the tags of songs that were in ours', () => {
    const from = (ids: string[], at: string) => st().applyServerState({
      queue: ids.map((id) => toSyncSong(song(id))), originalQueue: [], currentIndex: 0, currentPositionMs: 0, isPlaying: false, volume: 1, isShuffled: false,
      activeDevice: { id: null, name: null, type: null }, queueUpdatedAt: at, positionUpdatedAt: at, playStateUpdatedAt: at, updatedAt: at,
    });
    from(['a', 'pick', 'new'], '2099-01-01T00:00:00.000Z'); // an edit there
    expect(tags()).toEqual({ ai: ['pick'], drip: ['pick'], autoplay: [], yours: [] });
    from(['z'], '2099-01-02T00:00:00.000Z'); // another list
    from(['a', 'pick'], '2099-01-03T00:00:00.000Z');
    expect(tags().ai).toEqual([]);
  });

  it('picking another song of the same list changes nothing', () => {
    st().playSong('auto');
    expect(tags()).toEqual({ ai: ['pick'], drip: ['pick'], autoplay: ['auto'], yours: ['mine'] });
  });
});
