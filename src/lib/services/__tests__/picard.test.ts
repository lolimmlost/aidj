import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ apiFetch: vi.fn(), creds: vi.fn(), stars: vi.fn(), repoint: vi.fn(), find: vi.fn(), tell: vi.fn(), remove: vi.fn(), catchUp: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { select: () => ({ from: async () => [{ id: 'admin' }, { id: 'ana' }, { id: 'new' }] }) } }));
vi.mock('../navidrome/core', () => ({ apiFetch: m.apiFetch, getAuthToken: async () => 't', buildSubsonicUrl: (e: string) => new URL(`http://nd/rest/${e}`) }));
vi.mock('../navidrome-users', () => ({ getNavidromeUserCreds: m.creds }));
vi.mock('../song-repoint', () => ({ loadStarState: m.stars, repointSongId: m.repoint }));

vi.mock('../library-catch-up', () => ({ catchUp: m.catchUp }));
vi.mock('../song-remove', () => ({ removeSongReferences: m.remove }));
vi.mock('../lidarr-correct', () => ({ findInLidarr: m.find, tellLidarr: m.tell, wasWrongArtist: (a: string, b: string) => !b.startsWith(a) }));
vi.mock('@/lib/config/config', () => ({ getConfig: () => ({ lidarrUrl: 'http://lidarr' }) }));

import { afterMoves, changeSong, deleteSong, newDownloads, saveDownload } from '../picard';

let asked: string[], sent: Record<string, unknown>, scans: boolean[], picard: () => Response;
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('PICARD_URL', 'http://picard:8765/');
  vi.stubEnv('PICARD_KEY', 'k');
  asked = []; scans = []; sent = {};
  picard = () => Response.json({ id: 'x', path: 'Nova Kite/Glow/Glow.mp3' });
  m.creds.mockImplementation(async (id: string) => (id === 'new' ? null : { username: id }));
  m.stars.mockImplementation(async (c: { username: string }) => ({ starred: new Set(c.username === 'ana' ? ['old'] : []), ghosts: new Set() }));
  m.repoint.mockResolvedValue({});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    asked.push(url.replace(/^http:\/\/(nd\/rest|picard:8765)\//, ''));
    if (url.startsWith('http://picard')) { sent = init?.body ? JSON.parse(String(init.body)) : {}; return picard(); }
    return Response.json({ 'subsonic-response': { scanStatus: { scanning: scans.shift() ?? false } } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('saving a download', () => {
  it('sends the tags, takes the wrong ones away, and moves likes to the new id afterwards', async () => {
    vi.useFakeTimers();
    m.apiFetch.mockResolvedValueOnce([{ id: 'other', path: 'x/Glow.mp3' }, { id: 'old', path: '_metube/a.mp3' }]).mockResolvedValue([{ id: 'fresh', path: 'Nova Kite/Glow/Glow.mp3' }]);
    expect(await saveDownload('_metube/a.mp3', 'a', { title: 'Glow', artist: 'Nova Kite' })).toEqual({ id: 'x', path: 'Nova Kite/Glow/Glow.mp3' });
    expect(sent).toMatchObject({ path: '_metube/a.mp3', tags: { title: 'Glow', artist: 'Nova Kite', albumartist: 'Nova Kite', album: 'Glow', tracknumber: '', musicbrainz_recordingid: '' } });
    expect(sent.tags).not.toHaveProperty('genre');
    expect(m.repoint).not.toHaveBeenCalled(); // nobody waits for the scan
    m.stars.mockImplementation(async () => ({ starred: new Set(), ghosts: new Set() })); // Navidrome hides Ana's star now
    await vi.advanceTimersByTimeAsync(20_000);
    expect(m.repoint.mock.calls.map(([i]) => [i.userId, i.oldId, i.newId, i.navidrome, i.stars?.starred.has('old')])).toEqual([['admin', 'old', 'fresh', true, false], ['ana', 'old', 'fresh', true, true], ['new', 'old', 'fresh', false, undefined]]);
  });

  it('catches up once, after the last of several saves', async () => {
    vi.useFakeTimers();
    m.apiFetch.mockResolvedValue([]);
    m.catchUp.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(600_000); // nothing left of the other tests
    m.catchUp.mockClear();
    const save = () => saveDownload('_metube/a.mp3', 'a', { title: 'Glow', artist: 'Nova Kite' });
    for (let i = 0; i < 3; i++) { await save(); await vi.advanceTimersByTimeAsync(100_000); }
    expect(m.catchUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.catchUp).toHaveBeenCalledTimes(1);
  });

  it('changes nothing when Navidrome does not answer', async () => {
    m.apiFetch.mockRejectedValue(new Error('down'));
    await expect(saveDownload('_metube/a.mp3', 'a', { title: 'Glow', artist: 'Nova Kite' })).rejects.toThrow('nothing was changed');
    expect(asked).toEqual([]);
  });

  it("passes Picard's reason on, and says when it isn't running", async () => {
    m.apiFetch.mockResolvedValue([]);
    picard = () => Response.json({ message: 'There is a file already: A/B.mp3' }, { status: 409 });
    await expect(saveDownload('p', 'a', { title: 'T', artist: 'A' })).rejects.toMatchObject({ status: 409, message: 'There is a file already: A/B.mp3' });
    picard = () => Response.json({ message: 'Wrong key.' }, { status: 401 });
    await expect(newDownloads()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('PICARD_KEY') });
    picard = () => { throw new TypeError('refused'); };
    await expect(newDownloads()).rejects.toThrow("isn't running");
  });
});

describe('a song in the library', () => {
  const row = { id: 'old', path: 'Wrong Band/Old/Glow.mp3', title: 'Glow', artist: 'Wrong Band', album: 'Old', genre: 'Rock', year: 2017 }, inLidarr = { artistId: 1 };
  beforeEach(() => { vi.useFakeTimers(); m.apiFetch.mockResolvedValue([row]); m.find.mockResolvedValue(inLidarr); m.tell.mockResolvedValue('Told.'); m.remove.mockResolvedValue(undefined); });
  afterEach(() => vi.runAllTimersAsync());

  it('is changed where it is, and Lidarr hears about a wrong artist', async () => {
    expect(await changeSong('old', { title: 'Glow', artist: 'Nova Kite' }, { move: false, lidarr: true })).toMatchObject({ lidarr: 'Told.' });
    expect(sent).toMatchObject({ path: row.path, move: false, tags: { artist: 'Nova Kite', tracknumber: '' } });
    expect(m.find).toHaveBeenCalledWith(row.path, 'Wrong Band');
    expect(m.tell).toHaveBeenCalledWith(inLidarr, true);
  });

  it('keeps its track number when it is the same song, and Lidarr is left alone', async () => {
    await changeSong('old', { title: 'Glow', artist: 'Wrong Band', album: 'Old', genre: 'House' }, { move: false, lidarr: true });
    expect(sent.tags).toEqual({ genre: 'House' }); // not the album artist, a full date or several artists either
    await changeSong('old', { title: 'Glow (Live)', artist: 'Wrong Band', album: 'Old', genre: 'Rock', date: '2017' }, { move: false, lidarr: true });
    expect(sent.tags).toEqual({ title: 'Glow (Live)' });
    expect(m.find).not.toHaveBeenCalled();
  });

  it('is saved also when Lidarr is down, and says so', async () => {
    m.find.mockRejectedValue(new Error('down'));
    expect((await changeSong('old', { title: 'Glow', artist: 'Nova Kite' }, { move: true, lidarr: true })).lidarr).toContain("didn't answer");
    expect(m.tell).not.toHaveBeenCalled();
  });

  it('leaves likes and playlists when it is deleted, but not when Picard refuses', async () => {
    m.stars.mockImplementation(async (c: { username: string }) => ({ starred: new Set(c.username === 'ana' ? ['old'] : []), ghosts: new Set() }));
    picard = () => Response.json({ message: 'no' }, { status: 409 });
    await expect(deleteSong({ songId: 'old' }, true)).rejects.toThrow('no');
    expect([m.remove.mock.calls.length, m.tell.mock.calls.length]).toEqual([0, 0]);
    picard = () => Response.json({ id: 'x' });
    expect(await deleteSong({ songId: 'old' }, false)).toEqual({ id: 'x', lidarr: '' });
    expect(m.remove).toHaveBeenCalledWith('old', ['ana']);
    expect(m.tell).not.toHaveBeenCalled();
  });

  it('is not touched when the library has another song or none for the id', async () => {
    for (const rows of [[], [{ ...row, id: 'z' }], [{ ...row, missing: true }]]) {
      m.apiFetch.mockResolvedValue(rows);
      await expect(deleteSong({ songId: 'old' }, true)).rejects.toMatchObject({ status: 404 });
    }
    expect(asked).toEqual([]);
  });

  it('says when the plugin is too old', async () => {
    picard = () => Response.json({ message: 'Unknown.' }, { status: 404 });
    await expect(deleteSong({ songId: 'old' }, true)).rejects.toThrow('too old');
  });
});

describe('after a move', () => {
  const move = { oldId: 'old', fans: [], path: 'N/Glow.mp3', artist: 'N', title: 'Glow' };
  it('waits for a running scan, starts its own and waits for that', async () => {
    scans = [true, false, true, true, false];
    m.apiFetch.mockResolvedValue([{ id: 'fresh', path: 'music/N/Glow.mp3' }]);
    await afterMoves([move], 0);
    expect(asked).toEqual(['getScanStatus', 'getScanStatus', 'startScan', 'getScanStatus', 'getScanStatus']);
    expect(m.repoint).toHaveBeenCalledTimes(3);
  });

  it('leaves everything when the song kept its id, is not found, or was never in the library', async () => {
    m.apiFetch.mockResolvedValueOnce([{ id: 'old', path: 'N/Glow.mp3' }]).mockResolvedValueOnce([{ id: 'z', path: 'N/Other Glow.mp3' }]);
    await afterMoves([move, move, { ...move, oldId: null }], 0);
    expect(m.repoint).not.toHaveBeenCalled();
  });
});

it('reads the artist out of the title of a download', async () => {
  picard = () => Response.json({ songs: [{ path: '_metube/a.mp3', title: 'Nova Kite - Glow (Official Video)', artist: 'Channel' }, { path: '_metube/No Tags.mp3', title: '', artist: '' }] });
  expect((await newDownloads()).map((s) => [s.title, s.search])).toEqual([['Nova Kite - Glow (Official Video)', { artist: 'Nova Kite', title: 'Glow' }], ['No Tags', { artist: '', title: 'No Tags' }]]);
});
