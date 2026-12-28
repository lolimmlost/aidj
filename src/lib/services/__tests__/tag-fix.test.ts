import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../navidrome/core', () => ({ apiFetch }));

import { bestRelease, findMatches, pathForPicard, picardSession, sessionFor, songsToFix } from '../tag-fix';

const REC = 'a0000000-0000-4000-8000-000000000001', REL = 'b0000000-0000-4000-8000-000000000001';
const read = (file: Buffer) => JSON.parse(gunzipSync(file).toString('utf8'));
beforeEach(() => apiFetch.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe('songs that need a look', () => {
  it('are the newest with an empty genre or no match, and say why', async () => {
    apiFetch.mockResolvedValue([
      { id: '1', title: 'Fine', artist: 'A', genre: 'House', mbzRecordingID: REC },
      { id: '2', title: 'Nova Kite - Glow (Official Video)', artist: 'Some Channel', genre: 'Music', duration: 200 },
      { id: '3', title: 'Plain', artist: '[Unknown Artist]', mbzRecordingID: REC },
    ]);
    const songs = await songsToFix(' ');
    expect(songs.map((s) => [s.id, s.problems])).toEqual([['2', ['genre "Music"', 'not matched to MusicBrainz']], ['3', ['no genre']]]);
    expect(songs[0].search).toEqual({ artist: 'Nova Kite', title: 'Glow' });
    expect(songs[1].search).toEqual({ artist: '', title: 'Plain' });
  });

  it('a search shows good ones too: a wrong match looks fine', async () => {
    apiFetch.mockResolvedValue([{ id: '1', title: 'Fine', artist: 'A', genre: 'Rock', mbzRecordingID: REC }]);
    expect(await songsToFix('fine & so')).toHaveLength(1);
    expect(apiFetch.mock.calls[0][0]).toContain('title=fine%20%26%20so');
  });
});

describe('matches', () => {
  const recording = (id: string, title: string, artist: string, length: number) => ({ id, title, length, 'artist-credit': [{ name: artist, joinphrase: ' & ' }, { name: 'Guest' }], releases: [{ id: REL, title: 'Glow', status: 'Official', date: '2017-01-13' }] });
  const answers = (over: Record<string, () => Response>) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    for (const [part, answer] of Object.entries(over)) if (url.includes(part)) return answer();
    return Response.json({});
  }));

  it('puts the one that fits first, and names who did not answer', async () => {
    answers({
      'musicbrainz.org': () => Response.json({ recordings: [recording('r1', 'Glow (radio edit)', 'Nova Kite', 211000), recording(REC, 'Glow', 'Nova Kite', 273000)] }),
      'deezer.com': () => new Response('', { status: 500 }),
      'itunes.apple.com': () => Response.json({ results: [{ trackName: 'Glow', artistName: 'Nova Kite', collectionName: 'Glow - Single', releaseDate: '2017-01-13T08:00:00Z', primaryGenreName: 'Dance', trackTimeMillis: 274000, trackViewUrl: 'https://x/1' }] }),
    });
    const { matches, silent } = await findMatches({ artist: 'Nova Kite', title: 'Glow', duration: 274 });
    expect(silent).toEqual(['Deezer']);
    expect(matches.map((m) => [m.source, m.title, m.sure])).toEqual([['MusicBrainz', 'Glow', true], ['iTunes', 'Glow', true], ['MusicBrainz', 'Glow (radio edit)', false]]);
    expect(matches[0]).toMatchObject({ artist: 'Nova Kite & Guest', recordingId: REC, releaseId: REL, genre: 'Dance' }); // the genre is iTunes'
    expect(matches[1]).toMatchObject({ album: 'Glow', date: '2017-01-13', genre: 'Dance' });
  });

  it('Deezer refusing with a 200 is no "nothing found"', async () => {
    answers({ 'deezer.com': () => Response.json({ error: { code: 4 } }) });
    expect((await findMatches({ artist: 'Nova Kite', title: 'Glow', duration: 274 })).silent).toEqual(['Deezer']);
  });

  it('asks MusicBrainz again when it is busy', async () => {
    let n = 0;
    answers({ 'musicbrainz.org': () => (n++ ? Response.json({ recordings: [recording(REC, 'Glow', 'Nova Kite', 273000)] }) : new Response('', { status: 503 })) });
    expect(await findMatches({ artist: 'Nova Kite', title: 'Glow', duration: 274 })).toMatchObject({ silent: [], matches: [{ recordingId: REC }] });
  });

  it('takes the first official release over a collection and a bootleg', () => {
    expect(bestRelease([
      { id: 'c', title: 'Hits', status: 'Official', date: '2015', 'release-group': { 'secondary-types': ['Compilation'] } },
      { id: 'x', title: 'Boot', status: 'Bootleg', date: '2010' }, { id: 'n', title: 'Undated', status: 'Official' }, { id: 'a', title: 'Single', status: 'Official', date: '2017' },
    ])?.id).toBe('a');
    expect(bestRelease([])).toBeUndefined();
  });
});

describe('the file for Picard', () => {
  it('finds the file on a Mac, on Linux and on Windows', () => {
    expect(pathForPicard('/Volumes/music/', 'A/B/01 - C.mp3')).toBe('/Volumes/music/A/B/01 - C.mp3');
    expect(pathForPicard('M:\\', 'A/C.mp3')).toBe('M:\\A\\C.mp3');
    expect(pathForPicard('\\\\nas\\music', 'A/C.mp3')).toBe('\\\\nas\\music\\A\\C.mp3');
  });

  it("writes the new tags, takes away what belonged to the wrong song, and leaves Picard's settings alone", () => {
    const s = read(picardSession([
      { path: '/m/b\u2028é.mp3', pick: { songId: '1', title: 'Glow', artist: 'Nova Kite, Guest', albumArtist: 'Nova Kite', genre: 'Dance' } },
      { path: '/m/a.mp3', pick: { songId: '2', title: 'Glow', artist: 'Nova & Kite', album: 'LP', date: '2017', recordingId: REC, releaseId: REL } },
    ]));
    expect(s).not.toHaveProperty('options');
    expect(s.items[0]).toMatchObject({ file_path: '/m/b\u2028é.mp3', location: { type: 'unclustered' }, metadata: { tags: { title: ['Glow'], artist: ['Nova Kite, Guest'], albumartist: ['Nova Kite'], album: ['Glow'], genre: ['Dance'], date: [], tracknumber: [], musicbrainz_recordingid: [], acoustid_id: [] } } });
    expect(s.items[1].metadata.tags).toMatchObject({ albumartist: ['Nova & Kite'], album: ['LP'], date: ['2017'], musicbrainz_recordingid: [REC], musicbrainz_albumid: [REL], musicbrainz_artistid: [] });
    expect(s.items[1].metadata.tags).not.toHaveProperty('genre'); // the old one stays
  });

  it('is YAML that Picard can read', () => {
    expect(gunzipSync(picardSession([{ path: '/m/b\u2028.mp3', pick: { songId: '1', title: 'x', artist: 'y' } }])).toString()).not.toContain('\u2028');
  });

  it('a song that only lacks a genre keeps its track number', async () => {
    const pick = { songId: '1', title: 'Glow', artist: 'Nova Kite', album: 'LP', genre: 'House' };
    const tags = async (album: string) => {
      apiFetch.mockResolvedValue([{ id: '1', path: 'a.mp3', title: 'Glow', artist: 'Nova Kite', album }]);
      return read((await sessionFor('/m', [pick])).file).items[0].metadata.tags;
    };
    expect(await tags('LP')).toEqual({ title: ['Glow'], artist: ['Nova Kite'], albumartist: ['Nova Kite'], album: ['LP'], genre: ['House'] });
    expect(await tags('Hits')).toMatchObject({ tracknumber: [] });
  });

  it('leaves out songs whose file is gone', async () => {
    apiFetch.mockResolvedValue([{ id: '1', path: 'A/1.mp3' }, { id: '2', path: 'A/2.mp3', missing: true }]);
    const { file, gone } = await sessionFor('/m', ['1', '2', '3'].map((songId) => ({ songId, title: 'T', artist: 'A' })));
    expect(gone).toBe(2);
    expect(read(file).items.map((i: { file_path: string }) => i.file_path)).toEqual(['/m/A/1.mp3']);
  });
});
