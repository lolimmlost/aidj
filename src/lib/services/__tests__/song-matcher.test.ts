/**
 * Tests for the matcher's YouTube-rip title normalization (#131): a library track
 * stored under its full video title (e.g. "Cloonee & Prospa - Good Girl (ft…)")
 * must still match the requested title ("Good Girl") instead of being declared
 * no_match and needlessly re-downloaded.
 */

import { describe, it, expect } from 'vitest';
import {
  stripLeadingArtistPrefix,
  calculateMatchScore,
  parseTitle,
  artistMatchSimilarity,
  normalizeString,
  stringSimilarity,
  titleMatch,
} from '../song-matcher';
import type { ExportableSong } from '../playlist-export';
import type { PlatformSearchResult } from '../song-matcher';

describe('stripLeadingArtistPrefix', () => {
  it('strips a leading artist prefix that overlaps the artist', () => {
    expect(
      stripLeadingArtistPrefix('Cloonee & Prospa - Good Girl (ft. Tristan Henry)', 'Cloonee')
    ).toBe('Good Girl (ft. Tristan Henry)');
  });

  it('strips when the prefix contains any artist token', () => {
    expect(stripLeadingArtistPrefix('zvle - 1MY', 'zvle')).toBe('1MY');
  });

  it('leaves a genuine "A - B" title alone when the prefix is unrelated to the artist', () => {
    // "Home" is the artist; the title legitimately contains a dash.
    expect(stripLeadingArtistPrefix('Resonance - Part II', 'Home')).toBe('Resonance - Part II');
  });

  it('returns the title unchanged when there is no dash', () => {
    expect(stripLeadingArtistPrefix('Good Girl', 'Cloonee')).toBe('Good Girl');
  });
});

describe('calculateMatchScore with polluted candidate titles', () => {
  const source: ExportableSong = { title: 'Good Girl', artist: 'Cloonee', platform: 'spotify' };
  const cand = (title: string): PlatformSearchResult => ({
    platform: 'navidrome',
    platformId: 'abc',
    title,
    artist: 'Cloonee',
  });

  it('matches a junk YouTube-rip title to the clean requested title', () => {
    const clean = calculateMatchScore(source, cand('Good Girl'));
    const junk = calculateMatchScore(source, cand('Cloonee & Prospa - Good Girl (ft. Tristan Henry)'));
    // The stripped comparison should recover most of the title score.
    expect(junk.score).toBeGreaterThan(70);
    // And be in the same ballpark as the already-clean candidate.
    expect(clean.score - junk.score).toBeLessThan(15);
  });

  it('keeps feat/version info distinct for normal titles (no artist prefix)', () => {
    // A remix request should NOT be blurred into the original just because both
    // share a base title — the feat-leniency only applies to rip-style prefixes.
    const remixReq: ExportableSong = { title: 'Surround Sound (KAYTRANADA Remix)', artist: 'JID', platform: 'spotify' };
    const remixCand: PlatformSearchResult = { platform: 'navidrome', platformId: 'r', title: 'Surround Sound (KAYTRANADA Remix)', artist: 'JID' };
    const origCand: PlatformSearchResult = { platform: 'navidrome', platformId: 'o', title: 'Surround Sound (feat. 21 Savage & Baby Tate)', artist: 'JID' };
    const remixScore = calculateMatchScore(remixReq, remixCand).score;
    const origScore = calculateMatchScore(remixReq, origCand).score;
    // The exact remix must score higher than the (feat-only) original.
    expect(remixScore).toBeGreaterThan(origScore);
  });
});

// Real pending_review cases from a 4,350-song Spotify import (2026-11-16).
// Spotify lists featured artists in the title and every performer in the
// artist field; the library usually has the plain title + album artist.
describe('feat credits and artist lists', () => {
  const src = (title: string, artist: string, album?: string): ExportableSong => ({ title, artist, album, platform: 'spotify' });
  const cand = (title: string, artist: string, album?: string): PlatformSearchResult => ({ platform: 'navidrome', platformId: title, title, artist, album });
  const score = (s: ExportableSong, c: PlatformSearchResult) => calculateMatchScore(s, c);

  it('parses feat, remix and remaster segments', () => {
    expect(parseTitle("She's My Collar (feat. Kali Uchis)")).toEqual({ base: 'she s my collar', version: '' });
    expect(parseTitle('X (with 2 Chainz & Saudi)')).toEqual({ base: 'x', version: '' });
    expect(parseTitle('After Life - Oliverse Remix')).toEqual({ base: 'after life', version: 'oliverse remix' });
    expect(parseTitle('After Life (Oliverse remix)')).toEqual({ base: 'after life', version: 'oliverse remix' });
    expect(parseTitle("I'll Be Missing You (feat. Faith Evans & 112) - 2014 Remaster")).toEqual({ base: 'i ll be missing you', version: '' });
    expect(parseTitle('Toasty Nutty Bass - Radio Edit')).toEqual({ base: 'toasty nutty bass', version: '' });
    // A genuine "A - B" title / non-version parenthetical stays in the base
    expect(parseTitle('Resonance - Part II').base).toBe('resonance part ii');
    expect(parseTitle('Leisure Wear (Sit & Laugh)').base).toBe('leisure wear sit laugh');
  });

  it('treats a credit list as matching any subset of it', () => {
    expect(artistMatchSimilarity('Gorillaz;Kali Uchis', 'Gorillaz')).toBe(1);
    expect(artistMatchSimilarity('DJ Jazzy Jeff;Jazzyfatnastees;The Roots', 'The Roots')).toBe(1);
    expect(artistMatchSimilarity('ScHoolboy Q;2 Chainz;Saudi', 'ScHoolboy Q, 2 Chainz, Saudi')).toBe(1);
    expect(artistMatchSimilarity('Gorillaz', 'Radiohead')).toBeLessThan(0.5);
  });

  it.each([
    [src("She's My Collar (feat. Kali Uchis)", 'Gorillaz;Kali Uchis'), cand("She's My Collar", 'Gorillaz')],
    [src('The Next Movement', 'DJ Jazzy Jeff;Jazzyfatnastees;The Roots'), cand('The Next Movement', 'The Roots')],
    [src('After Life - Oliverse Remix', 'Tchami;Stacey Barthe;Oliverse'), cand('After Life (Oliverse remix)', 'Tchami')],
    [src('Wild Wild West (feat. Gunna)', 'Offset;Gunna'), cand('Wild Wild West', 'Offset')],
    [src('X (with 2 Chainz & Saudi)', 'ScHoolboy Q;2 Chainz;Saudi'), cand('X', 'ScHoolboy Q, 2 Chainz, Saudi')],
  ])('auto-matches %# (feat / credit-list only difference)', (s, c) => {
    expect(['high', 'exact']).toContain(score(s, c).confidence);
  });

  it('prefers the original over a remix when the original was requested', () => {
    const req = src('Turn off the Lights (feat. Alexis Roberts)', 'Chris Lake;Alexis Roberts');
    const orig = score(req, cand('Turn off the Lights', 'Chris Lake'));
    const remix = score(req, cand('Turn off the Lights (Cages remix)', 'Chris Lake'));
    expect(['high', 'exact']).toContain(orig.confidence);
    expect(orig.score).toBeGreaterThan(remix.score);
    expect(['high', 'exact']).not.toContain(remix.confidence);
  });

  it.each([
    // [requested, library candidate] — real false positives seen when album + duration matched
    [src('Morena', 'Tornillo', 'Morena'), cand('Morena', 'Panache Savage & X-Tayler', 'Morena')],
    [src('Smile', 'sophie meiers;Ben Beal', 'Smile'), cand('Smile', 'nohidea.', 'Smile')],
    [src('Mona June (feat. Angela Hunte)', 'Slightly Stoopid;Angela'), cand('Mona Lisa', 'Slightly Stoopid')],
    [src('E. Coli (feat. Earl Sweatshirt)', 'The Alchemist;Earl Sweatshirt'), cand('E Coli (instrumental)', 'The Alchemist')],
    [src('Extraterrestrial', 'TYNAN;Kompany'), cand('Extraterrestrial (VIP)', 'TYNAN')],
  ])('never auto-matches a different artist, title or version %#', (s, c) => {
    // Matching album + duration as in the real data; a single's "album" is just its title.
    const album = s.album ?? 'Same Album';
    const r = score({ ...s, album, duration: 200 }, { ...c, album: c.album ?? album, duration: 201 });
    expect(['high', 'exact']).not.toContain(r.confidence);
  });

  it.each([
    [src('Ms. Fat Booty', 'Mos Def', 'Black on Both Sides'), cand('Ms. Fat Booty', 'Yasiin Bey', 'Black on Both Sides')],
    [src('Castles Made of Sand', 'Jimi Hendrix', 'Axis: Bold as Love'), cand('Castles Made of Sand', 'The Jimi Hendrix Experience', 'Axis: Bold As Love')],
  ])('accepts an artist alias when album and duration both match %#', (s, c) => {
    expect(['high', 'exact']).toContain(score({ ...s, duration: 300 }, { ...c, duration: 301 }).confidence);
  });

  it.each([
    ['Everlong - Acoustic Version', 'Everlong (acoustic)'],
    ['Cream On Chrome - Single Edit', 'Cream on Chrome'],
    ['Early In The Morning - 12" Version', 'Early in the Morning'],
    ['2am', '2 AM'],
    ['UFO', 'U.F.O.'],
  ])('treats %s and %s as the same recording', (a, b) => {
    expect(['high', 'exact']).toContain(score(src(a, 'Artist'), cand(b, 'Artist')).confidence);
  });

  it('does not auto-match a different song by a featured artist', () => {
    const req = src('Wild Wild West (feat. Gunna)', 'Offset;Gunna');
    expect(['high', 'exact']).not.toContain(score(req, cand('Pushin P', 'Gunna')).confidence);
  });

  // Real pending_review cases from the 2026-11-16 re-import (YouTube rips in the library).
  it.each([
    [src('CANTU', 'Aminé', 'ONEPOINTFIVE'), cand('Aminé - CANTU (Audio)', 'Aminé')],
    [src('Wasi', 'Fazer', 'Wasi'), cand('Fazer - Wasi (Official Video)', 'Fazer')],
    [src('Kinda Like You', 'Devvy Dub', 'Kinda Like You'), cand('Devvy Dub - Kinda Like You (Official Visualizer)', 'Devvy Dub')],
    [src('HeadRight', 'DaNamesLB', 'HeadRight'), cand('DaNamesLB: "HeadRight" (Prod. by 46 Brock)', 'DaNamesLB')],
    [src('sidekick', 'dirty brunette', 'sidekick'), cand('dirty brunette - sidekick', 'dirtybrunetteVEVO')],
    [src('Haul (feat. Mohna) - Mixed', 'Christian Löffler;Mohna', 'Global Underground: Adapt (Mixed)'), cand('Haul', 'Christian Löffler')],
    [
      src('Snow In The Stadium (feat. Erick The Architect, Meechy Darko, Kirk Knight, CJ Fly & Issa Gold)', 'Beast Coast;Joey Bada$$;Flatbush Zombies;Erick the Architect', 'Escape From New York'),
      cand('Beast Coast - "Snow In The Stadium" (Produced by Erick The Architect)', 'FlatbushZombies TV'),
    ],
  ])('auto-matches a YouTube-rip upload %#', (s, c) => {
    expect(['high', 'exact']).toContain(score(s, c).confidence);
  });

  it('accepts a leading-words artist alias only with exact title and length', () => {
    const req = src('Cold Day in Hell', 'NITTI;Dr. Fresch', 'Cold Day in Hell');
    const lib = cand('Cold Day in Hell', 'Nitti Gritti');
    expect(['high', 'exact']).toContain(score({ ...req, duration: 144 }, { ...lib, duration: 145 }).confidence);
    expect(['high', 'exact']).not.toContain(score(req, lib).confidence);
    // Same shape, different act: lengths differ, so it stays in review
    expect(['high', 'exact']).not.toContain(
      score({ ...src('I MIGHT', 'Tay GMBO'), duration: 150 }, { ...cand('I MIGHT', 'Tay Zonday'), duration: 210 }).confidence
    );
  });

  it('keeps a live request away from the studio recording', () => {
    const r = score(src('The Thunder Rolls - Live', 'Garth Brooks', 'Live in Germany 1995'), cand('The Thunder Rolls', 'Garth Brooks'));
    expect(['high', 'exact']).not.toContain(r.confidence);
  });

  it('does not strip a title word that merely looks like video noise', () => {
    expect(parseTitle('Video Games').base).toBe('video games');
    expect(parseTitle('Video Games (Official Video)').base).toBe('video games');
  });
});

// #263: the old ASCII-only normalizer deleted every non-Latin letter, so any two
// Cyrillic / Japanese / Greek titles became "" and scored a perfect title match.
describe('non-Latin titles (#263)', () => {
  const src = (title: string, artist: string): ExportableSong => ({ title, artist, platform: 'spotify' });
  const cand = (title: string, artist: string): PlatformSearchResult => ({ platform: 'navidrome', platformId: title, title, artist });

  it('keeps Cyrillic, Japanese and Greek letters', () => {
    expect(normalizeString('плохохорошо')).toBe('плохохорошо');
    expect(normalizeString('東京')).toBe('東京');
    expect(normalizeString('ガンダム').length).toBeGreaterThan(0);
    // Accent folding still applies, as it does for Latin titles
    expect(normalizeString('Παράθυρο')).toBe('παραθυρο');
    // Punctuation around non-Latin words is still dropped
    expect(normalizeString('«Кино» — Группа крови!')).toBe('кино группа крови');
  });

  it('does not score two different non-Latin titles as identical', () => {
    expect(stringSimilarity('плохохорошо', 'Кино')).toBeLessThan(0.5);
    expect(stringSimilarity('東京', '大阪')).toBeLessThan(0.5);
    expect(stringSimilarity('Παράθυρο', 'Ουρανός')).toBeLessThan(0.5);
  });

  it('scores equal non-Latin titles as identical', () => {
    expect(stringSimilarity('плохохорошо', 'плохохорошо')).toBe(1);
    expect(stringSimilarity('ガンダム', 'ガンダム')).toBe(1);
    expect(stringSimilarity('Παράθυρο', 'παράθυρο')).toBe(1);
  });

  it('scores empty against empty as 0, not a perfect match', () => {
    expect(stringSimilarity('', '')).toBe(0);
    expect(stringSimilarity('!!!', '???')).toBe(0);
  });

  it('never auto-matches a different non-Latin song by the same artist', () => {
    const r = calculateMatchScore(src('плохохорошо', 'iskrit'), cand('Кино', 'iskrit'));
    expect(['high', 'exact']).not.toContain(r.confidence);
  });

  it('matches the real non-Latin title, not two empty strings', () => {
    const r = calculateMatchScore(src('iskrit – плохохорошо', 'iskrit'), cand('[iskrit, ioneweb] плохохорошо', 'iskrit'));
    // Before #263 the title part scored 0 here; the match rested on the artist alone.
    expect(titleMatch('iskrit – плохохорошо', '[iskrit, ioneweb] плохохорошо').similarity).toBeGreaterThan(0.6);
    expect(r.reason).toMatch(/Title/);
    expect(r.confidence).not.toBe('none');
  });
});
