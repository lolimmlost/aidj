/** The AI DJ's pieces that need no store. What the five ways do differently, all of it, is in ai-dj-five-ways.test.ts. */
import { describe, expect, it, vi } from 'vitest';
import type { Song } from '@/lib/types/song';
import { DEFAULT_RECOMMENDATION_SETTINGS as SETTINGS } from '@/lib/utils/preference-merge';
import { seedSongs, whatIsDue } from '../ai-dj-actions';
import { addSongs, tooLate } from '../ai-dj-answer';
import { buildRequest } from '../ai-dj-request';
import type { Way } from '../ai-dj-rules';
import { useAudioStore, type AudioState } from '../audio';

const NOW = Date.parse('2026-12-23T20:00:00Z');
const HOUR = 3_600_000;
const song = (id: string): Song => ({ id, name: id, artist: `Artist ${id}`, albumId: 'al', duration: 200, track: 1, url: `/s/${id}` });
/** The store as it starts, with these songs (letters), the first of them playing. */
const store = (letters: string, more: Partial<AudioState> = {}): AudioState => ({ ...useAudioStore.getInitialState(), playlist: [...letters].map(song), currentSongIndex: 0, ...more });
const letters = (songs: Song[]) => songs.map((x) => x.id).join('');

describe('what the AI DJ has to do', () => {
  const due = (ahead: number, played: number, skips = 0, minAhead?: number) =>
    whatIsDue({ playlist: [...'abcdefghijkl'].slice(0, ahead + 1).map(song), currentSongIndex: 0, songsPlayedSinceLastRec: played, aiDJConsecutiveSkips: skips }, { ...SETTINGS, aiDJQueueThreshold: 2, aiDJDripInterval: 3 }, minAhead).way;

  it('a refill with two songs left, also when a drip is due; else a drip every three songs', () => {
    expect([due(2, 0), due(2, 9), due(3, 2), due(3, 3)]).toEqual(['refill', 'refill', null, 'drip']);
  });

  it('for the iPhone, which wants 8 ahead, a refill with 7 left', () => {
    expect([due(7, 0, 0, 8), due(8, 0, 0, 8), due(2, 0, 0, 1)]).toEqual(['refill', null, 'refill']);
  });

  it('drips half as often after three skips in a row, and a third as often after five', () => {
    const every = (skips: number) => Array.from({ length: 12 }, (_, n) => n).find((n) => due(5, n, skips) === 'drip');
    expect([0, 2, 3, 4, 5, 9].map(every)).toEqual([3, 3, 6, 6, 9, 9]);
  });
});

it('seeding: two in ten is every fifth song, the nearest five at most, and none of the AI DJ’s own', () => {
  const ahead = [...'abcdefghijklmnopqrstuvwxyz'].map(song);
  expect([1, 2, 3, 5].map((density) => letters(seedSongs(ahead, density, new Set())))).toEqual(['aku', 'afkpu', 'adgjm', 'acegi']);
  expect(letters(seedSongs(ahead, 2, new Set(['f'])))).toBe('akpuz');
});

describe('the request', () => {
  const ask = (way: Way, s: AudioState) => buildRequest(way, s, SETTINGS, s.playlist[s.currentSongIndex], NOW);

  it('what was picked lately: up to the very hour', () => {
    const s = store('a', { aiDJRecentlyRecommended: [2, 4, 8].flatMap((h) => [{ songId: `${h}h`, timestamp: NOW - h * HOUR, artist: `${h}h` }, { songId: `<${h}h`, timestamp: NOW - h * HOUR + 1, artist: `<${h}h` }]) });
    expect(ask('refill', s).excludeSongIds).toEqual(['2h', '<2h', '<4h', 'a']);
    expect(ask('refill', s).excludeArtists).toEqual(['2h', '<2h', '4h', '<4h', '<8h']);
    expect(ask('nudge', s).excludeSongIds).toEqual(['<2h', 'a']);
  });

  it('at the start and the end of a queue there are fewer songs around it', () => {
    expect(ask('drip', store('ab'))).toMatchObject({ excludeSongIds: ['a', 'b'], recentQueue: [], excludeArtists: ['artist b'] });
    expect(ask('drip', store('abc', { currentSongIndex: 2 }))).toMatchObject({ excludeSongIds: ['a', 'b', 'c'], recentQueue: ['a', 'b'].map(song), excludeArtists: [] });
  });

  it('no artist is no artist to avoid', () => {
    const s = store('abc', { aiDJRecentlyRecommended: [{ songId: 'x', timestamp: NOW }] });
    s.playlist[1] = { ...s.playlist[1], artist: undefined };
    expect(ask('drip', s).excludeArtists).toEqual(['artist c']);
  });
});

describe('the songs', () => {
  const add = (way: Way, s: AudioState, found: string, how = {}) => {
    const { change, added } = addSongs(way, s, [...found].map(song), { now: NOW, ...how });
    return { queue: letters(change.playlist), added: letters(added), change };
  };

  it('a drip goes behind what you chose to play next, a refill at the end', () => {
    const s = store('abcd', { userQueuedSongIds: { b: 'next', c: 'now' } });
    expect(add('drip', s, 'x').queue).toBe('abcxd');
    expect(add('refill', s, 'xy').queue).toBe('abcdxy');
  });

  it('seeding: each after its song, unless that has played or is gone', () => {
    const seedOf = new Map([['x', 'c'], ['y', 'a'], ['z', 'gone'], ['d', 'b']]);
    expect(add('seed', store('abcd'), 'xyzd', { seedOf })).toMatchObject({ queue: 'abcxd', added: 'x' });
  });

  it('More like this: only new songs, all within the next few', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { queue, added } = add('nudge', store('abcdefghij'), 'xbyz', { spread: 3 });
    vi.restoreAllMocks();
    expect([...added].sort().join('')).toBe('xyz');
    expect(queue.replace(/[xyz]/g, '')).toBe('abcdefghij');
    expect(Math.max(...[...'xyz'].map((id) => queue.indexOf(id)))).toBeLessThanOrEqual(6);
  });

  it('the queue it was given stays as it is, and so do its marks', () => {
    const s = store('abcd', { aiQueuedSongIds: new Set(['b']), aiDJArtistBatchCounts: new Map([['artist x', { count: 1, lastQueued: NOW }]]) });
    for (const way of ['drip', 'refill', 'nudge', 'seed', 'autoplay'] as const) add(way, s, 'x', { seedOf: new Map([['x', 'b']]) });
    expect([letters(s.playlist), [...s.aiQueuedSongIds], s.aiDJArtistBatchCounts.get('artist x')?.count, s.aiDJRecentlyRecommended]).toEqual(['abcd', ['b'], 1, []]);
  });

  it('artists: counted for two hours, and one that rests is noted until then', () => {
    const s = store('a', { aiDJArtistBatchCounts: new Map([['new', { count: 1, lastQueued: NOW - 2 * HOUR }], ['old', { count: 5, lastQueued: NOW - 2 * HOUR - 1 }]]) });
    const { change } = add('refill', s, 'x', { resting: { Tired: NOW + 1, Rested: NOW, Odd: 'soon' } });
    expect([...change.aiDJArtistBatchCounts!.keys()]).toEqual(['new', 'artist x']);
    expect([...change.aiDJArtistFatigueCooldowns!]).toEqual([['tired', NOW + 1]]);
  });
});

it('too late: another list by then, a queue that is long again, or the AI DJ switched off', () => {
  const then = store('abc', { aiDJEnabled: true });
  const [a] = then.playlist;
  const late = (way: Way, live: AudioState, few = 2) => tooLate(way, then, live, a, few);
  expect((['drip', 'refill', 'nudge', 'seed', 'autoplay'] as const).map((way) => late(way, then))).toEqual([null, null, null, null, null]);
  expect([late('drip', store('xyz')), late('drip', store('xya')), late('nudge', store('xyz')), late('nudge', store('xya'))]).toEqual(['new list', null, 'new list', null]);
  expect([late('refill', store('abcd')), late('refill', store('ay')), late('refill', store('xy')), late('refill', store(''))]).toEqual(['queue no longer low', null, 'new list', 'new list']);
  expect([late('seed', { ...then, aiDJEnabled: false }), tooLate('seed', { ...then, aiDJEnabled: false }, { ...then, aiDJEnabled: false }, a)]).toEqual(['switched off', null]);
});
