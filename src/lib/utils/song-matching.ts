/**
 * "Is this library song the song I mean?", answered in one place (#220).
 *
 * A title is taken apart first: the title itself, and what stands around it in
 * brackets, after a dash or after a pipe. Such an addition
 *   - says nothing about the recording ("(Official Video)", "- 2011 Remaster",
 *     "feat. X", "- Wavelengths EP"): it is dropped; or
 *   - names another recording ("(Live)", "(X Remix)", "(Part 2)"): it must be on
 *     both sides, whatever the length, for an instrumental is as long as the song; or
 *   - is another cut or something we don't know ("(Radio Edit)", "(Day)"): only
 *     the same length shows that it is the same recording.
 * Whole words are compared, never parts of them: "Outlaw" is not in "Outlawz" (#255).
 *
 * How sure the answer must be depends on what is done with it, so the caller
 * says so. Between two songs with an artist, a title and maybe a length:
 *
 *   title / artist                    dedup           repoint
 *   same / same                       yes             yes
 *   same but for an addition / same   yes             if the length is the same
 *   same / in part                    same length     same length
 *   same but for an addition / part   same length     exactly the same length
 *   same / another, or unknown        exact length    exactly the same length
 *   anything else                     no              no
 *
 * More than twice as long is never the same, and an "Intro" always needs the length: artists have
 * several. The same album and length are as good as exactly the same length. `detect` and `verify`
 * read the title of a video, where artist and title stand in one line and in any order, so there
 * half (0.5) or most (0.6) of the words will do.
 */
import { normalizeArtistName } from './artist-name-match';
import { primaryArtist } from './primary-artist';
import { parseRealArtistTitle, stripVideoQualifiers } from './song-artist-title';

export type Strictness =
  /** Is this download plausibly the one we asked for? A wrong yes is caught by `verify`. */
  | 'detect'
  /** Is it safe to keep this download? */
  | 'verify'
  /** Does the library have this song already? */
  | 'dedup'
  /** May likes, plays and playlists move to this song? That can't be undone, so in doubt: no. */
  | 'repoint';

export interface SongFacts {
  artist?: string | null;
  title?: string | null;
  album?: string | null;
  /** Seconds. A whole number counts as rounded down, as Navidrome's search answers. */
  duration?: number | null;
}

export interface Verdict {
  /** `unsure`: it could be, but something is missing or speaks against it. Never act on it, but do say it. */
  answer: 'yes' | 'unsure' | 'no';
  /** For the log: "same title, same artist, same length". */
  reason: string;
}

// ── Words ───────────────────────────────────────────────────────────────────

// As codes on purpose: in most editors the curly ones look like the straight one,
// and a class that was meant to hold both held only one (#652).
const APOSTROPHES = /[\u0060\u00B4\u02BB\u02BC\u2018-\u201B\u2032]/g;
const QUOTES = /[\u00AB\u00BB\u201C-\u201F\u2033\u300C-\u300F]/g;
const DASHES = /[\u2010-\u2015\u2212]/g;

/** The same text with one kind of apostrophe, quote, dash, bracket and "&". */
function plain(text: string | null | undefined): string {
  return (text ?? '')
    .replace(APOSTROPHES, "'")
    .replace(QUOTES, '"')
    .normalize('NFKC')
    .replace(DASHES, '-')
    .replace(/[[{\u3010\u3014]/g, '(')
    .replace(/[\]}\u3011\u3015]/g, ')')
    .replace(/&|\s\+\s/g, ' & ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Two spellings of one word: "Rock & Roll" and "Rock 'n' Roll", "Pt. 2" and "Part II", "(Inst.)" and "(Instrumental)". */
const SAME_WORD = new Map(
  [
    'n and', 'part pt', 'remix rmx remixed remixes', 'version ver versions', 'mix mixes', 'edit edits', 'session sessions',
    'demo demos', 'cover covers', 'vocal vocals', 'instrumental instrumentals inst instr', 'acapella cappella acappella',
  ].flatMap((line) => {
    const [word, ...others] = line.split(' ');
    return others.map((other) => [other, word] as const);
  })
);
const PART_NUMBER = new Map(
  ['i one', 'ii two', 'iii three', 'iv four', 'v five', 'vi six'].flatMap((names, i) =>
    names.split(' ').map((name) => [name, String(i + 1)] as const)
  )
);

/** Folded words: no case, accents or punctuation ("Don’t" is "dont", "U.F.O." is "ufo"); every script stays. */
function words(text: string | null | undefined): string[] {
  const out: string[] = [];
  for (const token of plain(text).split(' ')) {
    // "Joey Bada$$", "A$AP"
    const word = normalizeArtistName(/\p{L}/u.test(token) ? token.replace(/\$/g, 's') : token);
    if (!word) continue;
    const same = SAME_WORD.get(word) ?? word;
    out.push((out.at(-1) === 'part' && PART_NUMBER.get(same)) || same);
  }
  return out;
}

/** Equal for two spellings of the same text, also "2 AM" and "2am". "!!!" has no letters, but is a name. */
function key(text: string | null | undefined): string {
  return words(text).join('') || plain(text).toLowerCase();
}

// ── Artists ─────────────────────────────────────────────────────────────────

/** What stands in the artist field when nobody is known. */
const NOBODY = new Set(['', 'unknown', 'unknownartist', 'various', 'variousartists', 'va']);
const isNobody = (artist: string | null | undefined) => NOBODY.has(key(artist));

/** Always stands between two artists. */
const SEPARATOR = /\s*[;|\u2022\u00B7]\s*|\s+(?:feat|ft|featuring)\b\.?\s*(?=\S)/i;
/** Can be part of a name too: "Sam & Dave", "Nick Cave and the Bad Seeds". */
const MAYBE_SEPARATOR = /\s*[,\u00D7]\s*|\s+(?:&|x|and|with|vs\.?|\/)\s+/i;

/** An artist's words; a leading "The" doesn't count. */
function nameWords(name: string): string[] {
  const all = words(name);
  return all.length > 1 && all[0] === 'the' ? all.slice(1) : all;
}
const nameKey = (name: string) => nameWords(name).join('') || key(name);

interface Names {
  /** What surely is an artist: "Sam & Dave" and "Otis Redding" in "Sam & Dave feat. Otis Redding". */
  credits: string[];
  /** The first name in each: "Sam", "Otis Redding". */
  firsts: string[];
  /** Every name on its own: "Sam", "Dave", "Otis Redding". */
  each: string[];
}

function namesIn(artist: string): Names {
  const channel = plain(artist);
  const artists =
    channel.replace(/\s*-\s*topic$/i, '').replace(/\s*vevo$/i, '').replace(/\s+official$/i, '') || channel;
  const out: Names = { credits: [], firsts: [], each: [] };
  for (const credit of artists.split(SEPARATOR).filter(Boolean)) {
    const first = primaryArtist(credit); // "Tyler, The Creator" stays whole
    const names = first.includes(',')
      ? [first, ...credit.slice(first.length).split(MAYBE_SEPARATOR)]
      : credit.split(MAYBE_SEPARATOR);
    const each = names.map((n) => n.trim()).filter(Boolean);
    out.credits.push(credit);
    out.firsts.push(...each.slice(0, 1));
    out.each.push(...each);
  }
  return out;
}

/**
 * `same`: an artist of one is the artist, or the first of the artists, of the other; or they share all names
 * of the shorter list. `part`: they share a name that may only be half of a band's ("Dave" and "Sam & Dave"),
 * or one name is in the other ("tuner" and "bad tuner", "Tay" and "Tay Zonday").
 */
export type ArtistFit = 'same' | 'part' | 'unknown' | 'other';

export function compareArtists(a: string | null | undefined, b: string | null | undefined): ArtistFit {
  if (isNobody(a) || isNobody(b)) return 'unknown';
  const x = namesIn(a ?? '');
  const y = namesIn(b ?? '');
  const isIn = (names: string[], others: string[]) => names.some((n) => others.some((m) => nameKey(n) === nameKey(m)));
  if (isIn(x.credits, [...y.credits, ...y.firsts]) || isIn(x.firsts, y.credits)) return 'same';

  const [few, many] = [new Set(x.each.map(nameKey)), new Set(y.each.map(nameKey))].sort((p, q) => p.size - q.size);
  const shared = [...few].filter((n) => many.has(n)).length;
  if (shared > 1 && shared === few.size) return 'same'; // the same people in another order
  if (shared > 0) return 'part';

  // Not half a name: the Iron of "Iron & Wine" says nothing about "Iron Maiden"
  const isInside = (names: Names, others: Names) =>
    names.credits.map(nameWords).some((n) =>
      [...others.credits, ...others.each].map(nameWords).some(
        (m) => n.length < m.length && n.join('').length > 2 && n.every((w) => m.includes(w))
      )
    );
  return isInside(x, y) || isInside(y, x) ? 'part' : 'other';
}

const bestFit = (fits: ArtistFit[]): ArtistFit =>
  (['same', 'part'] as const).find((fit) => fits.includes(fit)) ?? 'other';

// ── Titles ──────────────────────────────────────────────────────────────────

const set = (list: string) => new Set(list.split(' '));
/** Alone or together these say nothing about the recording: "(Official HD Video)", "(50th Anniversary Edition)". */
const NOISE = set(
  'official music video audio lyric lyrics visualizer visualiser mv hd hq 4k explicit original album lp ep ' +
    'reissue edition deluxe anniversary expanded bonus'
);
/** With one of these a "mix" or "version" is the usual one: "(Original Mix)", "(Album Version)". */
const USUAL = set('official explicit original album lp ep deluxe');
/** The same recording, cut or mixed another way. */
const CUT = set('edit radio single extended club short long full clean dirty mono stereo mixed inch');
/** Another recording, or another piece of music. */
const RECORDING = set(
  'live acoustic unplugged session rehearsal demo take alternate outtake rerecorded stripped orchestral cover tribute ' +
    'instrumental acapella vocal karaoke backing remix bootleg flip rework mashup vip dub ' +
    'slowed sped nightcore reverb 8d boosted reversed loop reprise part'
);
const FILLER = set('version mix track super special limited a at by for from in n of on the with');
const isNumber = (word: string) => /^\d+(?:st|nd|rd|th)?$/.test(word);
const isYear = (word: string) => /^(?:19|20)\d\d$/.test(word);
const isRemaster = (word: string) => word.startsWith('remaster');
const isLabelWord = (word: string) =>
  [NOISE, CUT, RECORDING, FILLER].some((list) => list.has(word)) || isNumber(word) || isRemaster(word);

/** "feat. X", "(Prod. by X)"; "(with X)" only in brackets, for "Creed - With Arms Wide Open" is a title. */
const CREDIT = /^(?:(?:feat|ft|featuring|prod)\b|(?:produced|vocals) by\b|w\/)/i;
const GUEST = /^(?:(?:feat|ft|featuring|with)\b\.?|w\/)\s*/i;
/** With one of these it's no guest either: "Stay (With Me)", "(With Strings)". */
const NO_GUEST = set('me you u us him her it them strings orchestra choir band intro outro');

/** Between the parts of a title: a spaced dash, bullet, tilde or slash, or a pipe. */
const BETWEEN = /(?:^|\s+)-+(?:\s+|$)|\s*\|\s*|\s+[/~\u2022\u00B7]+\s+/;
/** An addition without any sign before it: "Song feat. X", "Song Official Video HD". */
const LOOSE = /^(.+?)\s+((?:feat|ft|featuring|prod)\b\.?\s*\S.*|[^\p{L}\p{N}\s]*(?:official\s(?:\w+\s)?(?:video|audio|visuali[sz]er)|(?:music|lyrics?)\svideo)\b.*)$/iu;
const FILE_TYPE = /\.(?:mp3|m4a|flac|ogg|opus|wav|aac|webm|mp4|mkv)$/i;
/** Titles that an artist uses again on the next album. */
const USED_AGAIN = /^(?:intro|outro|interlude|skit|prelude|untitled|freestyle|track\d+)$/;

type Kind = 'text' | 'noise' | 'credit' | 'release' | 'cut' | 'recording';
interface Piece {
  text: string;
  bracket: boolean;
  kind: Kind;
}

/** An album's name without its "EP" or "LP". */
const releaseKey = (name: string | null | undefined) => key(plain(name).replace(/\s+\(?(?:ep|lp)\)?$/i, ''));

/** What an addition says, if `text` is one. */
function kindOf(text: string, bracket = false, albums: string[] = []): Kind {
  const all = words(text);
  const has = (list: Set<string>) => all.some((w) => list.has(w));
  if (CREDIT.test(text) || (bracket && all[0] === 'with' && !has(NO_GUEST))) return 'credit';
  if (has(RECORDING)) return 'recording';
  if (!stripVideoQualifiers(`(${text})`) || all.some(isRemaster)) return 'noise';
  if (all.every(isLabelWord)) {
    const otherVersion = all.some((w) => w === 'mix' || w === 'version') && !has(USUAL);
    if (has(CUT) || otherVersion) return 'cut';
    if (has(NOISE) || !all.length) return 'noise';
    return all.every(isYear) ? 'release' : 'cut'; // "(2011)"; but "(1)"
  }
  // Somebody's own: "(KAYTRANADA Edit)", "(Japanese Version)"
  if (all.some((w) => w === 'mix' || w === 'version' || w === 'edit')) return 'recording';
  if (/^(?:ep|lp|ost|soundtrack)$/.test(all.at(-1) ?? '') || albums.includes(releaseKey(text))) return 'release';
  return 'text';
}

/** Never a title of its own: "Radio Edit", "2011 Remaster". "Radio", "Music" and "1979" are songs too. */
function isLabel(text: string): boolean {
  const all = words(text);
  const last = all.filter((w) => !isNumber(w)).at(-1) ?? '';
  if (!all.every(isLabelWord)) return false;
  return isRemaster(last) || (all.length > 1 && /^(?:edit|version|mix|remix|video|audio|visuali[sz]er|session|edition|track)$/.test(last));
}

/** Bracket groups on their own, the rest cut at every separator. */
function piecesOf(raw: string | null | undefined, isArtist: (text: string) => boolean): Omit<Piece, 'kind'>[] {
  const all = plain(raw).replace(FILE_TYPE, '');
  const out: Omit<Piece, 'kind'>[] = [];
  const add = (bracket: boolean, ...texts: string[]) => {
    for (const text of texts) if (text.trim()) out.push({ text: text.trim(), bracket });
  };
  const addText = (text: string) => {
    for (const part of text.trim().split(BETWEEN)) {
      const [, title = part, addition = ''] = (/^\d+ ft /i.test(part) ? null : part.match(LOOSE)) ?? []; // "6 ft Under"
      // 'DaNamesLB: "HeadRight"', 'Vaundy「怪獣の花唄」'; 'Insincere by Sun Room'
      const artistFirst = title.match(/^([^:"]+)(?::\s|(?="))(.+)$/);
      const artistLast = title.match(/^(.+)\sby\s(.+)$/i);
      if (artistFirst && isArtist(artistFirst[1])) add(false, artistFirst[1], artistFirst[2]);
      else if (artistLast && isArtist(artistLast[2])) add(false, artistLast[1], artistLast[2]);
      else add(false, title);
      add(false, addition);
    }
  };
  let depth = 0;
  let from = 0;
  for (let i = 0; i < all.length; i++) {
    const opens = all[i] === '(' && depth++ === 0;
    const closes = all[i] === ')' && depth > 0 && --depth === 0;
    if (opens) addText(all.slice(from, i));
    if (closes) add(true, all.slice(from, i));
    if (opens || closes) from = i + 1;
  }
  if (depth > 0) add(true, all.slice(from)); // never closed
  else addText(all.slice(from));
  return out.length ? out : [{ text: all, bracket: false }];
}

interface Title {
  /** The title itself, as written. */
  body: string;
  /** The additions that count, for the log and the search. */
  additions: string;
  /** Everything but noise: when equal, it's the same title however it is cut up. */
  whole: string;
  /** The body and its additions, without another cut's label. */
  words: string[];
  /** The same with the artists and the release that stand in the title. */
  allWords: string[];
  recording: Set<string>;
  cut: Set<string>;
  unknown: Set<string>;
  release: string;
  guests: string[];
  /** Artists of the two songs that stand in the title: "CREAM SODA – VIBY", "Skin On Skin - TULLE". */
  artists: string[];
  /** The one it opens with, as a rip does: "CREAM SODA". */
  opensWith: string;
}

function readTitle(raw: string | null | undefined, artists: string[], albums: string[] = []): Title {
  const fit = (text: string) => bestFit(artists.map((a) => compareArtists(text, a)));
  const pieces: Piece[] = piecesOf(raw, (text) => fit(text) === 'same').map((p) => ({
    ...p,
    kind: kindOf(p.text, p.bracket, albums),
  }));

  // An artist's name is no part of the title, as long as there is a title besides it.
  const named: string[] = [];
  let opensWith = '';
  for (const [i, piece] of pieces.entries()) {
    const opens = i === 0 && !piece.bracket;
    // Further on, "Live" is the recording, also when the band is called Live
    const canBeName = opens ? piece.kind !== 'credit' : piece.kind === 'text' || piece.kind === 'release';
    const hasTitle = piece.bracket || pieces.some((p) => p !== piece && !p.bracket && p.kind !== 'credit' && !isLabel(p.text));
    if (!canBeName || !hasTitle) continue;
    const how = fit(piece.text);
    if (how !== 'same' && !(how === 'part' && opens)) continue;
    piece.kind = 'credit';
    named.push(piece.text);
    if (opens) opensWith = piece.text;
  }

  // The title is what comes first, but for "Wavelengths EP - Cnxn" and "1989 - Style".
  const open = pieces.filter((p) => !p.bracket && p.kind !== 'credit');
  const first = open.at(0) ?? pieces[0];
  const later = first.kind === 'release' || first.kind === 'noise' ? open.find((p) => p.kind === 'text') : undefined;
  const body = later ?? first;
  body.kind = 'text';

  const recording = new Set<string>();
  const cut = new Set<string>();
  for (const { kind, text } of pieces) {
    if (kind !== 'recording' && kind !== 'cut') continue;
    const all = words(text);
    const remastered = all.some(isRemaster); // "Live / Remastered 2011": the year is the remaster's
    const telling = all.filter(
      (w) => w !== 'edit' && !FILLER.has(w) && !NOISE.has(w) && !isRemaster(w) && !(remastered && isYear(w))
    );
    for (const w of telling) (kind === 'recording' && !CUT.has(w) ? recording : cut).add(w);
    if (kind === 'cut' && !telling.length) cut.add('edit');
  }

  const textOf = (...kinds: Kind[]) => pieces.filter((p) => kinds.includes(p.kind)).map((p) => p.text);
  return {
    body: body.text,
    additions: pieces.filter((p) => p !== body && ['text', 'cut', 'recording'].includes(p.kind)).map((p) => p.text).join(', '),
    whole: key(textOf('text', 'credit', 'release', 'cut', 'recording').join(' ')),
    words: words(textOf('text', 'recording').join(' ')),
    allWords: words(textOf('text', 'credit', 'release', 'recording').join(' ')),
    recording,
    cut,
    unknown: new Set(pieces.filter((p) => p !== body && p.kind === 'text').flatMap((p) => words(p.text))),
    release: textOf('release').map(releaseKey).join(''),
    guests: textOf('credit').filter((t) => GUEST.test(t)).map((t) => t.replace(GUEST, '')),
    artists: named,
    opensWith,
  };
}

/** `cut` and `addition`: the same but for that. `recording`: the same title, another recording. */
type TitleFit = 'same' | 'cut' | 'addition' | 'recording' | 'other';

function relation(a: Set<string>, b: Set<string>): 'equal' | 'one' | 'inside' | 'apart' {
  const shared = [...a].filter((w) => b.has(w)).length;
  if (shared === a.size && shared === b.size) return 'equal';
  if (!a.size || !b.size) return 'one';
  return shared === Math.min(a.size, b.size) ? 'inside' : 'apart';
}

function compareTitles(wanted: Title, found: Title): TitleFit {
  if (wanted.whole === found.whole) return 'same';
  // "Song Pt. 2" and "Song (Part 2)"
  const sameWords = wanted.words.join('') === found.words.join('') && wanted.words.length > 0;
  if (!sameWords && key(wanted.body) !== key(found.body)) return 'other';
  const recording = sameWords ? 'equal' : relation(wanted.recording, found.recording);
  const unknown = sameWords ? 'equal' : relation(wanted.unknown, found.unknown);
  // "(Live)" on one side only; "(Day)" on one side and "(Night)" on the other
  if (recording === 'one' || recording === 'apart' || unknown === 'apart') return 'recording';
  const otherGuests =
    wanted.guests.length > 0 && found.guests.length > 0 &&
    !wanted.guests.some((g) => found.guests.some((h) => compareArtists(g, h) !== 'other'));
  if (recording === 'inside' || unknown !== 'equal' || otherGuests) return 'addition';
  const otherRelease = !!wanted.release && !!found.release && wanted.release !== found.release;
  return otherRelease || relation(wanted.cut, found.cut) !== 'equal' ? 'cut' : 'same';
}

// ── Lengths ─────────────────────────────────────────────────────────────────

/** Another file of the same recording: other silence, another encoder, or rounded down. */
const SAME_LENGTH_S = 3;
/** The same file with other tags: all nine in #255 kept their length to 1/100 s, which is what Navidrome gives. */
const EXACT_LENGTH_S = 0.015;

type LengthFit = 'exact' | 'same' | 'near' | 'far' | 'unknown';

function compareLengths(a?: number | null, b?: number | null): { fit: LengthFit; gap: number } {
  if (!a || !b) return { fit: 'unknown', gap: 0 };
  const rounded = Number.isInteger(a) || Number.isInteger(b);
  const gap = rounded ? Math.abs(Math.floor(a) - Math.floor(b)) : Math.abs(a - b);
  if (!rounded && gap < EXACT_LENGTH_S) return { fit: 'exact', gap };
  if (gap <= SAME_LENGTH_S) return { fit: 'same', gap };
  // Twice as long is a loop, a set or a snippet; less can be the video's intro or another cut
  return { fit: Math.max(a, b) > 2 * Math.min(a, b) ? 'far' : 'near', gap };
}

// ── The verdict ─────────────────────────────────────────────────────────────

/** Two songs side by side, and how they compare. */
interface Comparison {
  wanted: Title;
  found: Title;
  title: TitleFit;
  artist: ArtistFit;
  /** The artist isn't in the artist field but in the title. */
  named: boolean;
  length: LengthFit;
  gap: number;
  sameAlbum: boolean;
}

function compare(wanted: SongFacts, found: SongFacts, strictness: Strictness): Comparison | null {
  const artists = [wanted.artist, found.artist].filter((a): a is string => !isNobody(a));
  // Two uploads of one song, each with its channel as the artist: both titles say "X - Song"
  const [lead, otherLead] = [wanted, found].map((s) => parseRealArtistTitle('', plain(s.title)));
  if (lead.artist && key(lead.artist) === key(otherLead.artist) && kindOf(readTitle(lead.title, []).body) === 'text') {
    artists.push(lead.artist);
  }
  const [album, otherAlbum] = [wanted.album, found.album].map(releaseKey);
  const [w, f] = [wanted, found].map((s) => readTitle(s.title, artists, [album, otherAlbum].filter(Boolean)));
  if (!w.whole || !f.whole) return null;

  let artist = compareArtists(wanted.artist, found.artist);
  let named = false;
  if (artist !== 'same') {
    const inWanted = bestFit(w.artists.map((name) => compareArtists(name, found.artist)));
    const inFound = bestFit(f.artists.flatMap((name) => [wanted.artist, ...w.artists].map((a) => compareArtists(a, name))));
    const inTitle = bestFit([inWanted, inFound]);
    if (inTitle === 'same' || (inTitle === 'part' && artist !== 'part')) {
      named = true;
      // "Coldplay - Fix You" by some channel, retagged since, is what reconciliation looks for. Everything else can
      // be a cover: "Fix You (Coldplay)" by Boyce Avenue, or a library that only has a rip by another channel.
      const isRetaggedRip = compareArtists(w.opensWith, found.artist) === 'same';
      artist = strictness === 'repoint' && artist === 'other' && !isRetaggedRip ? 'part' : inTitle;
    }
  }
  const { fit: length, gap } = compareLengths(wanted.duration, found.duration);
  // A single's album is just its title
  const sameAlbum = !!album && album === otherAlbum && album !== key(w.body);
  return { wanted: w, found: f, title: compareTitles(w, f), artist, named, length, gap, sameAlbum };
}

const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Arabic', 'Hebrew', 'Devanagari', 'Thai']
  .map((name) => new RegExp(`\\p{Script=${name}}`, 'u'));

/** An artist's name can't be in a title that has none of its letters ("UBEL", "Нормальная музыка"). */
function inOtherScript(artist: string, title: string): boolean {
  const [a, b] = [artist, title].map((text) => SCRIPTS.filter((s) => s.test(text)));
  return a.length > 0 && b.length > 0 && !a.some((s) => b.includes(s));
}

/** The share of `some` that is in `all`. What is found is taken out of `all`. */
function takeShare(some: string[], all: string[]): number {
  let hits = 0;
  for (const word of some) {
    const at = all.indexOf(word);
    if (at < 0) continue;
    all.splice(at, 1);
    hits++;
  }
  return some.length ? hits / some.length : 0;
}

/** The shares of the wanted title's and of its first artist's words that are in the found title, and what is left. */
function wordShares(c: Comparison, artist: string): { titleShare: number; nameShare: number; left: string[] } {
  const left = [...c.found.allWords];
  const titleShare = takeShare(c.wanted.words, left);
  return { titleShare, nameShare: takeShare(nameWords(namesIn(artist).each[0] ?? ''), left), left };
}

/** For `detect` and `verify`: the title of a video, with everything in it. */
function answerForVideo(c: Comparison, artist: string, strictness: 'detect' | 'verify'): Verdict['answer'] {
  const enough = strictness === 'detect' ? 0.5 : 0.6;
  const { titleShare, nameShare, left } = wordShares(c, artist);
  // Our title and nothing else. Fine if the artist can't be read there, or if few songs are called that;
  // but "Touch" could be anybody's (#145, #233).
  const bare = c.artist === 'unknown' && (c.title === 'same' || c.title === 'cut');
  const bareIsFine = bare && (c.wanted.words.length >= 3 || inOtherScript(artist, c.found.allWords.join(' ')));
  const sameTitle = c.title === 'same' || c.title === 'cut' || c.title === 'addition';
  if (!sameTitle && titleShare < enough) return 'no';
  if (c.artist !== 'same' && c.artist !== 'part' && nameShare < enough && !bareIsFine) return bare ? 'unsure' : 'no';
  if (c.length === 'far') return 'unsure';
  if (strictness === 'detect' || sameTitle) return 'yes';
  const otherRecording =
    c.title === 'recording' ||
    left.some((w) => RECORDING.has(w) && c.found.words.includes(w)) ||
    c.wanted.words.some((w) => RECORDING.has(w) && !c.found.allWords.includes(w));
  return otherRecording ? 'unsure' : 'yes';
}

/** For `dedup` and `repoint`: the table at the top of this file. */
function answerForLibrary(c: Comparison, artist: string, strictness: 'dedup' | 'repoint'): Verdict['answer'] {
  const sameTitle = c.title === 'same' || (strictness === 'dedup' && (c.title === 'cut' || c.title === 'addition'));
  const sameLength = c.length === 'exact' || c.length === 'same';
  const sameFile = c.length === 'exact' || (sameLength && c.sameAlbum); // the album: "Mos Def" is "Yasiin Bey" now
  if (c.title === 'other') {
    // An untagged "Little Mix Touch" may be Touch, but "Queen Bitch" isn't Bitch
    const { titleShare, nameShare } = wordShares(c, artist);
    return titleShare >= 0.6 && (c.artist === 'same' || nameShare === 1) ? 'unsure' : 'no';
  }
  const usedAgain = USED_AGAIN.test(c.wanted.words.join('')) && !c.sameAlbum;
  if (c.artist === 'other' || c.artist === 'unknown') {
    if (c.title === 'same' && sameFile && !usedAgain) return 'yes';
    return c.artist === 'unknown' ? 'unsure' : 'no';
  }
  if (c.title === 'recording' || (usedAgain && !(sameLength && c.gap < 1))) return 'unsure';
  if (c.artist === 'part') return (sameTitle ? sameLength : c.length === 'exact') ? 'yes' : 'unsure';
  if (!sameTitle) return sameLength ? 'yes' : 'unsure';
  return c.length === 'far' ? 'unsure' : 'yes';
}

const SAYS = {
  title: { same: 'same title', cut: 'another cut', addition: 'same title but for an addition', recording: 'another recording', other: 'another title' },
  artist: { same: 'same artist', part: 'artist in part', unknown: 'artist unknown', other: 'another artist' },
  length: { exact: 'exactly the same length', same: 'same length', near: 'another length', far: 'more than twice as long', unknown: 'length unknown' },
};

/** To choose between several: the first number that differs decides, lower is better. */
type Rank = [byLengthOnly: number, length: number, fit: number, gap: number];
const LENGTH_RANK = { exact: 0, same: 0, unknown: 1, near: 2, far: 3 };
const TITLE_RANK = { same: 0, cut: 2, addition: 2, recording: 4, other: 8 };
const ARTIST_RANK = { same: 0, part: 2, unknown: 4, other: 4 };

function judge(wanted: SongFacts, found: SongFacts, strictness: Strictness): Verdict & { rank: Rank } {
  const c = compare(wanted, found, strictness);
  if (!c) return { answer: 'no', reason: 'no title to compare', rank: [9, 9, 9, 9] };
  const answer =
    strictness === 'detect' || strictness === 'verify'
      ? answerForVideo(c, wanted.artist ?? '', strictness)
      : answerForLibrary(c, wanted.artist ?? '', strictness);
  const differs = c.title === 'cut' || c.title === 'addition' || c.title === 'recording';
  const reason =
    SAYS.title[c.title] + (differs ? ` ("${c.wanted.additions}" / "${c.found.additions}")` : '') +
    `, ${SAYS.artist[c.artist]}${c.named ? ' (named in the title)' : ''}` +
    `, ${SAYS.length[c.length]}`;
  const byLengthOnly = c.artist === 'other' || c.artist === 'unknown' ? 1 : 0;
  const fit = TITLE_RANK[c.title] + ARTIST_RANK[c.artist] + (c.named ? 1 : 0);
  return { answer, reason, rank: [byLengthOnly, LENGTH_RANK[c.length], fit, c.gap] };
}

/** Is `found` the song that is meant by `wanted`? */
export function judgeSong(wanted: SongFacts, found: SongFacts, strictness: Strictness): Verdict {
  const { answer, reason } = judge(wanted, found, strictness);
  return { answer, reason };
}

export interface Candidate extends SongFacts {
  id: string;
  /** When the library first saw the file (ISO), if known. */
  createdAt?: string | null;
}

export interface Choice<T> {
  /** Every song that matches, the best one first. */
  matches: { song: T; reason: string }[];
  /** Without a match: the best of the unsure ones, to say in the log why it's a miss. */
  closest: { song: T; reason: string } | null;
}

/**
 * The candidates that match, in the same order whatever order they came in: one by the right artist, the same
 * length, the closest title and artist, the closest length, one with an album, the newest file, the lowest id.
 * The newest because the file that was just retagged is newer than an old copy of the same song (#255).
 */
export function chooseSong<T extends Candidate>(wanted: SongFacts, candidates: T[], strictness: Strictness): Choice<T> {
  const judged = candidates.map((song) => {
    const { answer, reason, rank } = judge(wanted, song, strictness);
    return { song, answer, reason, rank: [...rank, song.album ? 0 : 1], createdAt: song.createdAt ?? '' };
  });
  type Judged = (typeof judged)[number];
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const order = (a: Judged, b: Judged) =>
    a.rank.map((n, i) => n - b.rank[i]).find((d) => d !== 0) ??
    (byText(b.createdAt, a.createdAt) || byText(a.song.id, b.song.id));
  const pick = (answer: Verdict['answer']) =>
    judged.filter((j) => j.answer === answer).sort(order).map(({ song, reason }) => ({ song, reason }));
  const matches = pick('yes');
  return { matches, closest: matches.length ? null : (pick('unsure')[0] ?? null) };
}

// ── Searching ───────────────────────────────────────────────────────────────

/** Words as written (Navidrome folds them itself), without the ones that another tagger writes differently. */
function searchWords(text: string): string[] {
  const all = plain(text).split(' ').filter(Boolean);
  const useful = all
    .map((w) => w.replace(/["()]/g, '').replace(/^'+|[',.!?:;]+$/g, ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w) && !/^(?:and|n)$/i.test(w));
  return useful.length ? useful : all;
}

export interface SearchTerms {
  /** For a search that wants every word (Navidrome's search3), from the most to the least particular. */
  words: string[];
  /** Bare titles, for a search by title. */
  titles: string[];
}

/**
 * What to search the library with, in this order, until something matches. A word too many finds nothing, so
 * noise, credits and all artists but the first stay out, and each next term asks for less. What it finds has to
 * be judged: search3 looks in the names of albums too.
 */
export function searchTerms(wanted: SongFacts): SearchTerms {
  const artist = isNobody(wanted.artist) ? '' : (wanted.artist ?? '');
  const readings = [{ artist, title: readTitle(wanted.title, artist ? [artist] : []) }];
  // The channel is the artist, and the title is "Real Artist - Real Title"
  const rip = parseRealArtistTitle('', plain(wanted.title));
  const ripTitle = readTitle(rip.title, []);
  if (rip.artist && !isLabel(ripTitle.body) && kindOf(ripTitle.body) !== 'release') {
    readings.push({ artist: rip.artist, title: ripTitle });
  }

  const [both, titleOnly, artistOnly]: string[][][] = [[], [], []];
  for (const { artist: by, title } of readings) {
    const name = searchWords((namesIn(by).each[0] ?? '').replace(/^the\s+(?=\S)/i, ''));
    const body = searchWords(title.body);
    const full = [...body, ...searchWords(title.additions)];
    if (name.length) both.push([...name, ...full], [...name, ...body]);
    titleOnly.push(full, body);
    artistOnly.push(name);
  }
  const terms = new Map<string, string>();
  for (const term of [...both, ...titleOnly, ...artistOnly]) {
    const sameWords = term.map((w) => w.toLowerCase()).sort().join(' ');
    if (sameWords && !terms.has(sameWords)) terms.set(sameWords, term.join(' '));
  }
  const titles = readings.map(({ title }) => title.body.replace(/"/g, '').trim()).filter(Boolean);
  return { words: [...terms.values()], titles: [...new Set(titles)] };
}
