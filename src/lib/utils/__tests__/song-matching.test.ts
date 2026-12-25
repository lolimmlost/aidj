/**
 * "Is this library song the song I mean?" (#220). The production cases are in
 * `song-matching-fixtures.ts`; the pairs here are made up to break the rules, most of
 * them at `repoint`: a wrong yes there moves somebody's like to another song.
 */
import { describe, it, expect } from 'vitest';
import { chooseSong, compareArtists, judgeSong, searchTerms, type SongFacts } from '../song-matching';
import { ALL_FIXTURES, foundBySearch3 } from './song-matching-fixtures';

type Song = [artist: string | undefined, title: string, duration?: number, album?: string];
const facts = ([artist, title, duration, album]: Song): SongFacts => ({ artist, title, duration, album });
const repoint = (wanted: Song, found: Song) => judgeSong(facts(wanted), facts(found), 'repoint');

describe('the cases from production', () => {
  const checks = ALL_FIXTURES.flatMap(({ from, wanted, found, expect: answers }) =>
    (Object.keys(answers) as (keyof typeof answers)[]).map((level) => ({ from, level, wanted, found, answer: answers[level] }))
  );

  it.each(checks)(
    '$from, $level: "$wanted.artist - $wanted.title" and "$found.artist - $found.title": $answer',
    ({ level, wanted, found, answer }) => {
      const verdict = judgeSong(wanted, found, level);
      expect(verdict.answer, verdict.reason).toBe(answer);
    }
  );
});

describe('the same song, written another way', () => {
  it.each<[Song, Song]>([
    // Curly and straight, as codes: they look the same in most editors (#652)
    [["Guns N' Roses", "Sweet Child O' Mine"], ['Guns N\u2019 Roses', 'Sweet Child O\u2019 Mine']],
    [['A', "Don't Stop"], ['A', 'Don\u02BCt Stop']],
    [['A', "Don't Stop"], ['A', 'Dont Stop']],
    [['A', '"Heroes"'], ['A', '\u201CHeroes\u201D']],
    [['Jay-Z', '99 Problems'], ['JAY\u2010Z', '99 Problems']],
    [['A', 'Song - Live'], ['A', 'Song \u2013 Live']],
    [['Beyonce', 'Deja Vu'], ['Beyoncé', 'Déjà Vu']],
    [['A$AP Rocky', 'L$D'], ['ASAP Rocky', 'LSD']],
    [['A', 'Rock & Roll'], ['A', 'Rock \u2019n\u2019 Roll']],
    [['A', 'Song, Pt. 2'], ['A', 'Song (Part II)']],
    [['A', 'Song (Instrumental)'], ['A', 'Song (Inst.)']],
    [['A', 'Song (Slowed + Reverb)'], ['A', 'Song (slowed & reverb)']],
    [['A', '6 ft Under'], ['A', '6 Ft Under']],
    // No letters at all is still a title
    [['!!!', '???'], ['!!!', '???']],
  ])('%j is %j', (wanted, found) => {
    expect(repoint(wanted, found)).toMatchObject({ answer: 'yes' });
  });
});

describe('what may be left out of a title', () => {
  it.each<[Song, Song]>([
    [['A', 'A - Song Official Video'], ['A', 'Song']],
    [['A', 'A - Song (Official Video) HD'], ['A', 'Song']],
    [['A', 'Song OFFICIAL MUSIC VIDEO HD'], ['A', 'Song']],
    [['Кино', 'Группа крови official video'], ['Кино', 'Группа крови']],
    [['A', 'Song (2011)'], ['A', 'Song']],
    [['A', 'Song (Special Edition)'], ['A', 'Song']],
    [['A', 'Song (50th Anniversary Edition)'], ['A', 'Song']],
    [['A', 'Song (Remastered by Someone in 2009)'], ['A', 'Song']],
    [['A', 'Song - 2011 Remaster'], ['A', 'Song']],
    [['A', '1979 feat. B'], ['A', '1979']],
    [['A', 'Wavelengths EP - Cnxn'], ['A', 'Cnxn']],
    [['A', 'Cnxn - Wavelengths'], ['A', 'Cnxn', undefined, 'Wavelengths EP']],
    [['A', '1989 - Style'], ['A', 'Style']],
  ])('%j is %j', (wanted, found) => {
    expect(repoint(wanted, found)).toMatchObject({ answer: 'yes' });
  });

  // The words of a label are titles too, and artists.
  it.each<[Song, Song]>([
    [['Oasis', 'Oasis - Live Forever (Official Video)'], ['Oasis', 'Live Forever']],
    [['Channel', 'Oasis - Live Forever (Remastered)'], ['Oasis', 'Live Forever']],
    [['The Smashing Pumpkins', 'The Smashing Pumpkins - 1979 (Official Music Video)'], ['The Smashing Pumpkins', '1979']],
    [['Arctic Monkeys', 'Arctic Monkeys - 505'], ['Arctic Monkeys', '505']],
    [['Madonna', 'Madonna - Music (Official Video)'], ['Madonna', 'Music']],
    [['Channel', 'Rammstein - Radio (Official Video)'], ['Rammstein', 'Radio']],
    [['Paramore', 'Paramore - Part II'], ['Paramore', 'Part II']],
    [['Taylor Swift', 'Taylor Swift - Long Live (Official Audio)'], ['Taylor Swift', 'Long Live']],
    [['Creed', 'Creed - With Arms Wide Open (Official Video)'], ['Creed', 'With Arms Wide Open']],
    [['Channel', 'a-ha - Take On Me'], ['a-ha', 'Take on Me']],
    [['Channel', 'Live - Lightning Crashes'], ['Live', 'Lightning Crashes']],
    [['LP', 'LP - Lost On You (Official Video)'], ['LP', 'Lost on You']],
    [['A', 'Music Video'], ['A', 'Music Video']],
    [['Prince', '1999 (2019 Remaster)'], ['Prince', '1999']],
    // A song named after its artist
    [['Bad Company', 'Bad Company - Bad Company (Official Audio)'], ['Bad Company', 'Bad Company']],
    [['Iron Maiden', 'Iron Maiden - 2015 Remaster'], ['Iron Maiden', 'Iron Maiden']],
    [['Black Sabbath', 'Black Sabbath - Remastered'], ['Black Sabbath', 'Black Sabbath']],
    [['Iron Maiden', 'Iron Maiden - Live'], ['Iron Maiden', 'Iron Maiden (Live)']],
  ])('%j is %j', (wanted, found) => {
    expect(repoint(wanted, found)).toMatchObject({ answer: 'yes' });
  });
});

describe('another song', () => {
  it.each<[Song, Song]>([
    [['A', 'Song'], ['A', 'Song 2']],
    [['A', 'Song Pt. 1'], ['A', 'Song, Pt. 2']],
    [['A', 'Now Here'], ['A', 'Nowhere Man']],
    [['A', 'Official Girl'], ['A', 'Girl']],
    [['Queen', 'Bitch', 200.12], ['Queen', 'Queen Bitch', 200.12]],
    [['A', '???'], ['A', '!!!']],
    [['A', 'constructor'], ['A', 'toString']],
    [['A', ''], ['A', '']],
    [['A', 'Song - Live'], ['B', 'Song - Live']],
    [['A', 'Hello - Goodbye'], ['B', 'Hello - Goodbye']],
    [['Air', 'Sexy Boy'], ['Airbourne', 'Sexy Boy']],
    // Gone for good, and somebody else has a song of that name
    [['Tyga', 'MAMACITA'], ['Travis Scott', 'Mamacita', 290]],
  ])('%j is not %j', (wanted, found) => {
    expect(repoint(wanted, found).answer).not.toBe('yes');
  });

  // An instrumental, or the song in another language, is exactly as long.
  it.each([
    'Live', 'Acoustic', 'Remix', 'KAYTRANADA Edit', 'Part 2', 'Instrumental', 'Inst.', 'Off Vocal', 'Backing Track',
    'Karaoke Version', 'Acappella', 'Japanese Ver.', 'Demo', 'Cover', 'Sped Up', 'Dub', "Taylor's Version",
  ])('"Song (%s)" is never "Song", not even at the same length', (addition) => {
    const [song, other]: Song[] = [['A', 'Song', 200.12], ['A', `Song (${addition})`, 200.12]];
    expect(repoint(song, other).answer).toBe('unsure');
    expect(repoint(other, song).answer).toBe('unsure');
  });

  it('knows the band Live from a live recording', () => {
    expect(repoint(['Live', 'Lightning Crashes (Live)', 200.12], ['Live', 'Lightning Crashes', 200.12]).answer).toBe('unsure');
    expect(repoint(['Live', 'Lightning Crashes - Live', 200.12], ['Live', 'Lightning Crashes', 200.12]).answer).toBe('unsure');
  });

  it('takes two different additions for two recordings', () => {
    expect(repoint(['A', 'Song (Day)', 200.12], ['A', 'Song (Night)', 200.12]).answer).toBe('unsure');
    expect(repoint(['A', 'Song (Live 1992)', 200.12], ['A', 'Song (Live 1994)', 200.12]).answer).toBe('unsure');
  });
});

describe('what the length says', () => {
  it.each<[Song, Song]>([
    [['A', 'Song (Radio Edit)'], ['A', 'Song']],
    [['A', 'Song'], ['A', 'Song (Extended Mix)']],
    [['A', 'Song (2010 Version)'], ['A', 'Song']],
    [['A', 'Song (1)'], ['A', 'Song']],
    [['A', 'Song [NCS Release]'], ['A', 'Song']],
    [['A', 'Song'], ['A', 'Song | A COLORS SHOW']],
    [['A', 'Song'], ['A', 'Song / Other']],
    [['A', 'Song (Bonus Beats)'], ['A', 'Song']],
    [['A', 'Song (Special Mix)'], ['A', 'Song']],
    [['A', 'Song (Anniversary Mix)'], ['A', 'Song']],
    [['A', 'Song (Video Version)'], ['A', 'Song']],
    [['A', 'Song (KAYTRANADA Edition)'], ['A', 'Song']],
    [['A', 'Song (With Strings)'], ['A', 'Song']],
    [['A', 'Stay (With Me)'], ['A', 'Stay']],
    [['A', 'Song (Live)'], ['A', 'Song (Live at Wembley)']],
    [['A', 'Song (feat. B)'], ['A', 'Song (feat. C)']],
    [['A', 'Song (1999)'], ['A', 'Song (2004)']],
    // An artist in part
    [['Sam & Dave', 'Hold On'], ['Dave', 'Hold On']],
    [['Tay', 'I Might'], ['Tay Zonday', 'I Might']],
    [['Jimi Hendrix', 'Fire'], ['The Jimi Hendrix Experience', 'Fire']],
    [['Coldplay', 'Fix You'], ['Boyce Avenue', 'Coldplay - Fix You']],
    // Who covers a song names the artist too. Only "Artist - Title" is how a rip is called
    [['Boyce Avenue', 'Fix You (Coldplay)'], ['Coldplay', 'Fix You']],
    [['Boyce Avenue', 'Fix You - Coldplay'], ['Coldplay', 'Fix You']],
    [['Boyce Avenue', 'Fix You by Coldplay'], ['Coldplay', 'Fix You']],
  ])('%j is %j if they are as long', ([artist, title], found) => {
    const other = (duration?: number): Song => [found[0], found[1], duration];
    expect(repoint([artist, title], other()).answer).toBe('unsure');
    expect(repoint([artist, title, 200.4], other(230)).answer).toBe('unsure');
    expect(repoint([artist, title, 200.4], other(202)).answer).toBe('yes');
  });

  it('another artist needs exactly the same length, and a rounded one proves nothing', () => {
    const wanted: Song = ['Insurgent Ft. Redapt', 'Release Me', 159.02];
    expect(repoint(wanted, ['civilian', 'release me', 159.02]).answer).toBe('yes');
    expect(repoint(wanted, ['civilian', 'release me', 159.06]).answer).toBe('no');
    expect(repoint(wanted, ['civilian', 'release me', 159]).answer).toBe('no'); // from search(), which rounds down
    expect(repoint(wanted, ['civilian', 'release me (live)', 159.02]).answer).toBe('no');
  });

  it('so does a song without an artist', () => {
    expect(repoint(['', 'Home', 200.12], ['X', 'Home', 201.3]).answer).toBe('unsure');
    expect(repoint(['', 'Hank the Dragon'], ['Landroid', 'Hank the Dragon', 200.12]).answer).toBe('unsure');
    expect(repoint(['Unknown Artist', 'Hank the Dragon', 200.12], ['Landroid', 'Hank the Dragon', 200.12]).answer).toBe('yes');
  });

  it('an artist and title that are the same may be longer or shorter, but not twice', () => {
    expect(repoint(['A', 'Song', 244.1], ['A', 'Song', 225]).answer).toBe('yes'); // the video's intro
    expect(repoint(['A', 'Song', 200.4], ['A', 'Song', 3600]).answer).toBe('unsure');
    expect(repoint(['A', 'Song', 200.4], ['A', 'Song', 30]).answer).toBe('unsure');
  });

  it('an Intro is only the same one at the same length', () => {
    expect(repoint(['A', 'Intro'], ['A', 'Intro']).answer).toBe('unsure');
    expect(repoint(['A', 'Intro', 45.2], ['A', 'Intro', 47.9]).answer).toBe('unsure');
    expect(repoint(['A', 'Intro', 45.2], ['A', 'Intro', 45]).answer).toBe('yes');
    expect(repoint(['A', 'Intro', undefined, 'Album'], ['A', 'Intro', 45, 'Album']).answer).toBe('yes');
    // There are so many that somebody else's is bound to be as long
    expect(repoint(['A', 'Intro', 45.12], ['B', 'Intro', 45.12]).answer).toBe('no');
  });
});

describe('keeping a download (verify)', () => {
  it.each<[Song, string, string]>([
    [['Sun Room', 'Insincere'], 'Sun Room - Insincere Live', 'unsure'],
    [['Live', 'Lightning Crashes'], 'Live - Lightning Crashes (Official Video)', 'yes'],
    [['U2', 'One'], 'Metallica - One (Official Video)', 'no'],
    [['U2', 'One'], 'U2 - One (Official Video)', 'yes'],
  ])('%j as "%s": %s', (wanted, title, answer) => {
    expect(judgeSong(facts(wanted), { title }, 'verify').answer).toBe(answer);
  });

  it('is unsure about one that is far too long', () => {
    expect(judgeSong(facts(['A', 'Song', 200]), { title: 'A - Song', duration: 3600 }, 'verify').answer).toBe('unsure');
  });
});

describe('compareArtists', () => {
  it.each([
    ['Wax Motif & Taiki Nulight', 'Wax Motif', 'same'],
    ['Taiki Nulight & Wax Motif', 'Wax Motif x Taiki Nulight', 'same'],
    ['Bob Marley', 'Bob Marley & The Wailers', 'same'],
    ['Florence + the Machine', 'Florence and the Machine', 'same'],
    ['Simon & Garfunkel', 'Simon and Garfunkel', 'same'],
    ['The Roots', 'Roots', 'same'],
    ['Tyler, The Creator', 'Tyler, the Creator feat. Kali Uchis', 'same'],
    ['DJ Jazzy Jeff;Jazzyfatnastees;The Roots', 'The Roots', 'same'],
    ['Gorillaz • Kali Uchis', 'Kali Uchis', 'same'],
    ['RuslanSilvr - Topic', 'RuslanSilvr', 'same'],
    ['dirtybrunetteVEVO', 'dirty brunette', 'same'],
    ['Lil Nas X', 'Lil Nas X', 'same'],
    ['Sam & Dave', 'Dave', 'part'],
    ['Tyler, The Creator', 'Tyler', 'part'],
    ['bad tuner', 'tuner', 'part'],
    ['Simon & Garfunkel', 'Simon & Milo', 'part'],
    ['Iron & Wine', 'Iron Maiden', 'other'],
    ['Phil Odd', 'Phil Collins', 'other'],
    ['Muse', 'Museum', 'other'],
    ['Air', 'The Airborne Toxic Event', 'other'],
    ['Lil Nas X', 'Lil Wayne', 'other'],
    ['Unknown Artist', 'Muse', 'unknown'],
    ['Various Artists', 'Muse', 'unknown'],
    ['', 'Muse', 'unknown'],
    [',', 'Muse', 'other'],
  ])('%j and %j: %s', (a, b, fit) => {
    expect(compareArtists(a, b)).toBe(fit);
    expect(compareArtists(b, a)).toBe(fit);
  });
});

/** Every order of a few things. */
function orders<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

describe('choosing between several', () => {
  const ids = (wanted: SongFacts, candidates: Parameters<typeof chooseSong>[1]) => {
    const answers = orders(candidates).map((c) => chooseSong(wanted, c, 'repoint').matches.map((m) => m.song.id).join(' '));
    expect(new Set(answers).size, 'the same in whatever order they come').toBe(1);
    return answers[0].split(' ');
  };

  // #255: the album's flac and two copies of the video's audio
  const skank = [
    { id: 'flac', artist: 'Wax Motif', title: 'Skank N Flex', album: 'Skank N Flex', duration: 200.74 },
    { id: 'mp3-b', artist: 'Wax Motif', title: 'Skank N Flex', album: 'Skank N Flex', duration: 201.05 },
    { id: 'mp3-a', artist: 'Wax Motif', title: 'Skank N Flex', album: 'Skank N Flex', duration: 201.05 },
  ];
  const wanted = { artist: 'Wax Motif & Taiki Nulight', title: 'Skank n Flex ft. Scrufizzer' };

  it('takes the copy with the same length, then the lowest id', () => {
    expect(ids({ ...wanted, duration: 201.05 }, skank)).toEqual(['mp3-a', 'mp3-b', 'flac']);
    const rounded = skank.map((s) => ({ ...s, duration: Math.floor(s.duration) }));
    expect(ids({ ...wanted, duration: 201.05 }, rounded)).toEqual(['mp3-a', 'mp3-b', 'flac']);
  });

  it('is as sure of itself without a length', () => {
    expect(ids(wanted, skank)).toEqual(['flac', 'mp3-a', 'mp3-b']);
  });

  it('prefers the file that was just retagged to an old copy (#255)', () => {
    const copies = [
      { id: 'a-old', artist: 'civilian', title: 'release me', album: 'release me', duration: 159.02, createdAt: '2026-07-02T10:00:00Z' },
      { id: 'b-new', artist: 'civillian', title: 'Release Me', album: 'Release Me', duration: 159.02, createdAt: '2026-10-01T22:00:00Z' },
    ];
    expect(ids({ artist: 'Insurgent Ft. Redapt', title: 'Release Me', duration: 159.02 }, copies)).toEqual(['b-new', 'a-old']);
  });

  it('prefers a tagged file to a rip, and the right artist to a length', () => {
    const song = { artist: 'Oasis', title: 'Whatever', duration: 380.12 };
    expect(
      ids(song, [
        { id: 'a-other', artist: 'Somebody', title: 'Whatever', album: 'X', duration: 380.12 },
        { id: 'b-rip', artist: 'Channel', title: 'Oasis - Whatever', duration: 380.12 },
        { id: 'c-untagged', artist: 'Oasis', title: 'Whatever', duration: 380.12 },
        { id: 'd-album', artist: 'Oasis', title: 'Whatever', album: 'Whatever', duration: 380.12 },
        { id: 'e-longer', artist: 'Oasis', title: 'Whatever', album: 'Live', duration: 420.5 },
      ])
    ).toEqual(['d-album', 'c-untagged', 'b-rip', 'e-longer', 'a-other']);
  });

  it('says what came closest when nothing matches', () => {
    const { matches, closest } = chooseSong(
      { artist: 'Operators', title: 'Cold Light' },
      [
        { id: 'other', artist: 'Somebody', title: 'Cold Light' },
        { id: 'live', artist: 'Operators', title: 'Cold Light (Live on KEXP)' },
      ],
      'repoint'
    );
    expect(matches).toEqual([]);
    expect(closest?.song.id).toBe('live');
    expect(closest?.reason).toBe('another recording ("" / "Live on KEXP"), same artist, length unknown');
  });
});

describe('searchTerms', () => {
  it.each<[string, string, string[]]>([
    // #652: a word too many finds nothing
    ["Guns N' Roses", 'Patience', ['Guns Roses Patience', 'Patience', 'Guns Roses']],
    ['Humble Goods', 'Cnxn - Wavelengths EP', ['Humble Goods Cnxn', 'Cnxn', 'Humble Goods']],
    // #255
    ['SUNDOZER', 'Warlock (Music Video)', ['SUNDOZER Warlock', 'Warlock', 'SUNDOZER']],
    ['Wax Motif & Taiki Nulight', 'Skank n Flex ft. Scrufizzer', ['Wax Motif Skank Flex', 'Skank Flex', 'Wax Motif']],
    // What tells it from another recording first, then without
    ['Tchami', 'After Life (Oliverse Remix)', ['Tchami After Life Oliverse Remix', 'Tchami After Life', 'After Life Oliverse Remix', 'After Life', 'Tchami']],
    // The channel is the artist
    ['Channel', 'Madonna - Music (Official Video)', ['Channel Madonna', 'Madonna Music', 'Madonna', 'Music', 'Channel']],
    ['', 'Hank the Dragon', ['Hank the Dragon']],
    ['Unknown Artist', 'Hank the Dragon', ['Hank the Dragon']],
    ['Кино', 'Группа крови (Official Video)', ['Кино Группа крови', 'Группа крови', 'Кино']],
    [',', 'Song', ['Song']],
    ['', '', []],
  ])('%j, %j', (artist, title, terms) => {
    expect(searchTerms({ artist, title }).words).toEqual(terms);
  });

  it('asks the same with a curly apostrophe as with a straight one', () => {
    const curly = searchTerms({ artist: 'Guns N\u2019 Roses', title: 'Knockin\u2019 on Heaven\u2019s Door' });
    expect(curly).toEqual(searchTerms({ artist: "Guns N' Roses", title: "Knockin' on Heaven's Door" }));
    expect(curly.words[0]).toBe("Guns Roses Knockin on Heaven's Door");
  });

  // #237: the titles that `cleanReconcileTitle` had to get right
  it.each([
    'Song (Official Audio)', 'Song [Official Video]', 'Song (official music video)', 'Song [Music Video]', 'Song (Lyric Video)',
    'Song [Official Lyric Video]', 'Song (Visualizer)', 'Song (Visualiser)', 'Song (Audio)', 'Song (Lyrics)', 'Song (Lyric)',
    'Song (Official Video) (Remastered 2011)', 'Song (Remastered 2009)', 'Song [Deluxe Edition]', 'Song - 2011 Remaster', 'Song (feat. Someone)',
  ])('%j is searched as "Song"', (title) => {
    expect(searchTerms({ title })).toEqual({ words: ['Song'], titles: ['Song'] });
  });

  it.each([
    ['Audio Song', 'Audio Song'],
    ['Video Killed the Radio Star', 'Video Killed the Radio Star'],
    ['(Official Video)', 'Official Video'],
    ['Song (Live)', 'Song Live'],
    ['Song (Acoustic)', 'Song Acoustic'],
  ])('%j is searched as %j', (title, first) => {
    expect(searchTerms({ title }).words[0]).toBe(first);
  });

  it('finds every song that repoint says yes to', () => {
    const lost = ALL_FIXTURES.filter((f) => f.expect.repoint === 'yes').filter(({ wanted, found }) => {
      const { words, titles } = searchTerms(wanted);
      return ![...words, ...titles].some((term) => foundBySearch3(term, found));
    });
    expect(lost).toEqual([]);
  });
});
