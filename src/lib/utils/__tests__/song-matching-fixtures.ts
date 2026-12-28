/**
 * Songs that a matcher got wrong (or must keep getting right), nearly all of them
 * from production. `wanted` is what AIDJ has, `found` what the library or MeTube has.
 * Only the levels that a case says something about have an answer.
 */
import type { SongFacts, Strictness, Verdict } from '../song-matching';

export interface Fixture {
  from: string;
  wanted: SongFacts;
  found: SongFacts;
  expect: Partial<Record<Strictness, Verdict['answer']>>;
}

const song = (artist: string | undefined, title: string, duration?: number, album?: string): SongFacts => ({
  artist,
  title,
  ...(duration ? { duration } : {}),
  ...(album ? { album } : {}),
});
/** A finished MeTube item: one line of text, no artist field. */
const video = (title: string): SongFacts => ({ title });

const yes = { repoint: 'yes', dedup: 'yes' } as const;
const no = { repoint: 'no', dedup: 'no' } as const;

/** Misses of #255 section 1 (and #237): the live copy has the same artist and length, but no video tag. */
export const MISSES_255: Fixture[] = [
  { from: '#255', wanted: song('RuslanSilvr', 'Lighter (Official Video)', 224.76), found: song('RuslanSilvr', 'Lighter', 224.76), expect: yes },
  { from: '#255', wanted: song('SUNDOZER', 'Warlock (Music Video)', 216.82), found: song('SUNDOZER', 'Warlock', 216.82), expect: yes },
  { from: '#255', wanted: song('ero808 x NXSTY', 'BAG IT UP (Official Music Video)', 183.43), found: song('ero808 x NXSTY', 'BAG IT UP', 183.43), expect: yes },
  { from: '#255', wanted: song('GW Harrison', 'Big Bad City (Official Audio)', 183.36), found: song('GW Harrison', 'Big Bad City', 183.36), expect: yes },
  { from: '#255', wanted: song('Greg Gonz', 'Oversimplified (Official Music Video)', 279.79), found: song('Greg Gonz', 'Oversimplified', 279.79), expect: yes },
  { from: '#255', wanted: song('Coopex', 'More Than Friends (Official Music Video)', 161.21), found: song('Coopex', 'More Than Friends', 161.21), expect: yes },
  { from: '#255', wanted: song('Wax Motif & Taiki Nulight', 'Skank n Flex ft. Scrufizzer', 201.05), found: song('Wax Motif', 'Skank N Flex', 201.05), expect: yes },
  { from: '#237', wanted: song('Coopex', 'More Than Friends'), found: song('Coopex', 'More Than Friends', 161.21), expect: yes },
  { from: '#308', wanted: song('bystander & emerge', 'ALL IN MY HEAD [Official Lyric Video]'), found: song('bystander & emerge', 'ALL IN MY HEAD', 180), expect: yes },
];

/** #255 section 2: accepted by "one title in the other, any artist, within 3 s". */
export const FALSE_MATCHES_255: Fixture[] = [
  { from: '#255', wanted: song('Deep Sea Arcade', 'Outlaw', 225.62), found: song('Terror Reid', 'Outlawz', 224), expect: no },
  { from: '#255', wanted: song('Ashtar Command', 'Gravity', 274.87), found: song('Gorillaz', 'Sound Check (Gravity)', 272.93), expect: no },
];

/** #255 section 3 and the retag its comments confirm: only the length says that it is the same file. */
export const RETAGGED_255: Fixture[] = [
  { from: '#255 comment', wanted: song('Insurgent Ft. Redapt', 'Release Me', 159.02), found: song('civilian', 'release me', 159.02), expect: yes },
  { from: '#255 comment', wanted: song('Insurgent Ft. Redapt', 'Release Me', 159.02), found: song('civilian', 'release me', 159), expect: no },
  { from: '#255 comment', wanted: song('Insurgent Ft. Redapt', 'Release Me'), found: song('civilian', 'release me', 159.02), expect: no },
  { from: '#255 section 3', wanted: song('kiLLa Laharl', 'Ghost Monkeys', 95.16), found: song('Faceless 1-7', 'Download My Conscious', 95.16), expect: no },
];

/** #652: the files were removed in Navidrome, so there is no length to go by. */
export const MISSES_652: Fixture[] = [
  { from: '#652', wanted: song("Guns N' Roses", 'Patience'), found: song('Guns N\u2019 Roses', 'Patience', 356.2), expect: yes },
  { from: '#652', wanted: song('Humble Goods', 'Cnxn - Wavelengths EP'), found: song('Humble Goods', 'Cnxn', 171.4), expect: yes },
  { from: '#652', wanted: song('Humble Goods', 'Verve - Wavelengths EP'), found: song('Humble Goods', 'Verve', 171.4), expect: yes },
  { from: '#652', wanted: song('Humble Goods', 'Low Key - Wavelengths EP'), found: song('Humble Goods', 'Low Key', 171.4), expect: yes },
  { from: '#652', wanted: song('Humble Goods', 'Even Keel - Wavelengths EP'), found: song('Humble Goods', 'Even Keel', 171.4), expect: yes },
  // Two songs of that EP are not each other
  { from: '#652', wanted: song('Humble Goods', 'Cnxn - Wavelengths EP'), found: song('Humble Goods', 'Verve - Wavelengths EP', 171.4), expect: no },
];

/** #220: songs the import called missing while the library had them, under a rip's title. */
export const LIBRARY_220: Fixture[] = [
  { from: '#220', wanted: song('Lukka', 'Fabric of The Cosmos'), found: song('Lukka', 'Fabric of The Cosmos'), expect: yes },
  { from: '#220', wanted: song('Landroid', 'Hank the Dragon'), found: song('Landroid', 'Hank the Dragon'), expect: yes },
  { from: '#220', wanted: song('TULLE', 'Skin On Skin'), found: song('TULLE', 'Skin On Skin - TULLE'), expect: yes },
  { from: '#220', wanted: song('TULLE', 'Skin On Skin'), found: song('Unknown Artist', 'Skin On Skin - TULLE'), expect: yes },
  { from: '#220', wanted: song('iskrit', 'плохохорошо'), found: song('Unknown Artist', 'iskrit, ioneweb - плохохорошо'), expect: yes },
  { from: '#263', wanted: song('iskrit', 'iskrit – плохохорошо'), found: song('iskrit', '[iskrit, ioneweb] плохохорошо'), expect: yes },
  { from: '#220', wanted: song('CREAM SODA', 'VIBY'), found: song('CREAM SODA', 'CREAM SODA – VIBY | Official Audio'), expect: yes },
  { from: '#264', wanted: song('Operators', 'Cold Light'), found: song('Operators', 'Cold Light (Live on KEXP)'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: '#264', wanted: song('Operators', 'Cold Light (Live on KEXP)'), found: song('Operators', 'Cold Light'), expect: { repoint: 'unsure', dedup: 'unsure' } },
];

/** What Lidarr answered for an artist or an album (#205, #220): the best of a bad lot, and it was taken. */
export const LIDARR_205: Fixture[] = [
  { from: '#205', wanted: song('byyron', 'x'), found: song('Don Byron', 'x'), expect: no },
  { from: '#205', wanted: song('sporen', 'x'), found: song('Spore', 'x'), expect: no },
  { from: '#220', wanted: song('Le Keep', 'How Did You Know You Were out of Love?'), found: song('Le Zoo', 'How Did You Know You Were out of Love?'), expect: no },
  { from: '#220', wanted: song('The Onur Show', 'So Long'), found: song('The Stone Roses', 'So Long'), expect: no },
  { from: '#220', wanted: song('Lastfragment', 'Sad'), found: song('Lastfragment', 'Scum'), expect: no },
  { from: '#220', wanted: song('Operators', 'Cold Light'), found: song('Operators', 'Cold Light'), expect: yes },
];

/** Titles that aren't Latin (#206, #263, Navidrome tags). */
export const OTHER_SCRIPTS: Fixture[] = [
  { from: '#263', wanted: song('iskrit', 'плохохорошо'), found: song('iskrit', 'Кино'), expect: no },
  { from: 'Cyrillic', wanted: song('Кино', 'Группа крови (Official Video)'), found: song('Кино', '«Группа крови»'), expect: yes },
  { from: 'Cyrillic', wanted: song('Кино', 'Группа крови'), found: song('Аквариум', 'Группа крови', 285), expect: no },
  { from: 'Japanese', wanted: song('Vaundy', '怪獣の花唄【Official Video】'), found: song('Vaundy', '怪獣の花唄'), expect: yes },
  { from: 'Japanese', wanted: song('Vaundy', '怪獣の花唄'), found: song('Vaundy', 'Vaundy「怪獣の花唄」'), expect: yes },
  { from: 'Japanese', wanted: song('Official髭男dism', 'Pretender［Official Video］'), found: song('Official髭男dism', 'Pretender'), expect: yes },
  { from: 'Japanese', wanted: song('民謡クルセイダーズ', 'ガンダム'), found: song('民謡クルセイダーズ', 'ｶﾞﾝﾀﾞﾑ'), expect: yes },
  { from: 'Japanese', wanted: song('くるり', '東京'), found: song('くるり', '大阪'), expect: no },
  { from: 'Japanese', wanted: song('くるり', '東京'), found: song('きのこ帝国', '東京', 300), expect: no },
  { from: 'Greek', wanted: song('Χάρις Αλεξίου', 'Παράθυρο'), found: song('ΧΑΡΙΣ ΑΛΕΞΙΟΥ', 'ΠΑΡΑΘΥΡΟ'), expect: yes },
];

/** The library check of the YouTube fallback (`libraryMatch`, `qualifierAmbiguity`), from its tests. */
export const LIBRARY_FALLBACK: Fixture[] = [
  { from: '#145', wanted: song('Valexus', 'Calling You'), found: song('Valexus', 'Calling You'), expect: yes },
  { from: '#145', wanted: song('Valexus;Beehav3', 'Calling You'), found: song('Valexus & Beehav3', 'Calling You'), expect: yes },
  { from: '#145', wanted: song('Wax Motif;Taiki Nulight;Scrufizzer', 'Skank N Flex (with Scrufizzer)'), found: song('Wax Motif', 'Wax Motif & Taiki Nulight - Skank n Flex ft. Scrufizzer'), expect: yes },
  { from: '#145', wanted: song('Valexus', 'Calling You'), found: song('Drake', 'Calling for You'), expect: no },
  { from: '#145', wanted: song('Valexus', 'Calling You'), found: song('Rooney', 'When Did Your Heart Go Missing?'), expect: no },
  { from: '#145', wanted: song('eric404', 'Wasting Time'), found: song('Some Other Artist', 'Wasting Time'), expect: no },
  { from: '#145', wanted: song('eric404', 'Wasting Time'), found: song(undefined, 'Wasting Time'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: '#145', wanted: song('eric404', 'Wasting Time'), found: song('Unknown Artist', 'Wasting Time'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: '#164', wanted: song('eric404', 'Wasting Time'), found: song('Unknown Artist', 'eric404 - Wasting Time'), expect: yes },
  { from: '#164', wanted: song('eric404', 'Wasting Time'), found: song('Various Artists', 'eric404 - Wasting Time (Official Audio)'), expect: yes },
  { from: '#164', wanted: song('Sun Room', 'Insincere'), found: song('Unknown Artist', 'Insincere by Sun Room'), expect: yes },
  { from: '#164', wanted: song('Little Mix', 'Touch'), found: song('Unknown Artist', 'Little Mix Touch'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: '#164', wanted: song('U2', 'One'), found: song('U2', 'One'), expect: yes },
  { from: '#164', wanted: song('U2', 'One'), found: song('U2, Green Day', 'One'), expect: yes },
  { from: '#164', wanted: song('U2', 'One'), found: song('U2000', 'One'), expect: no },
  { from: '#164', wanted: song('U2', 'One'), found: song('Metallica', 'One'), expect: no },
  { from: '#164', wanted: song('U2', 'U2 - One'), found: song(undefined, 'U2 - One'), expect: yes },
  { from: '#164', wanted: song('U2', 'One'), found: song('Unknown Artist', 'One'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  // The uploader's channel is the artist: enough to skip a download, but a like only moves with the length
  { from: '#264', wanted: song('Small Town Kid', 'Something Good'), found: song('House Muse', 'Small Town Kid - Something Good (Lyrics)'), expect: { repoint: 'unsure', dedup: 'yes' } },
  { from: '#264', wanted: song('Small Town Kid', 'Something Good', 200.4), found: song('House Muse', 'Small Town Kid - Something Good (Lyrics)', 201), expect: yes },
  { from: '#264', wanted: song('GW Harrison', 'Big Bad City'), found: song('Sink Or Swim', 'GW Harrison - Big Bad City (Official Audio)'), expect: { repoint: 'unsure', dedup: 'yes' } },
  { from: '#264', wanted: song('Small Town Kid', 'I Choose You (Day)'), found: song('Small Town Kid', 'I Choose You (Night)'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: '#264', wanted: song('DEVORA', 'What Doesn’t Kill Me (Live from Numbers)'), found: song('DEVORA', "What Doesn't Kill Me (Radio Edit)"), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: '#264', wanted: song('Bloom Phase', "I'll Dance With You (Feel Safe)"), found: song('Bloom Phase', "I'll Dance With You (Feel Safe)"), expect: yes },
  { from: '#264', wanted: song('Wax Motif', 'Skank N Flex (with Scrufizzer)'), found: song('Wax Motif', 'Skank n Flex (feat. Scrufizzer)'), expect: yes },
  { from: '#264', wanted: song('Some Artist', 'A Song (2011 Remaster)'), found: song('Some Artist', 'A Song (Deluxe Edition)'), expect: yes },
  { from: '#264', wanted: song('Some Artist', 'Song'), found: song('Some Artist', 'Song (Special Edition)'), expect: yes },
  { from: '#264', wanted: song('Some Artist', 'Song (Live)'), found: song('Some Artist', 'Song (Live)'), expect: yes },
  { from: '#264', wanted: song('Some Artist', 'Song'), found: song('Some Artist', 'Song (Day)'), expect: { repoint: 'unsure', dedup: 'yes' } },
  ...['Acoustic', 'Remix', 'Demo', 'Instrumental', 'Unplugged', 'Live Session', 'Cover', 'Karaoke'].map((q): Fixture => ({
    from: '#264', wanted: song('Some Artist', 'Song'), found: song('Some Artist', `Song (${q})`), expect: { repoint: 'unsure', dedup: 'unsure' },
  })),
  // Another cut of the same recording: the library has the song, but a like only moves when the length says so
  ...['Radio Edit', 'Extended Mix'].map((q): Fixture => ({
    from: '#264', wanted: song('Some Artist', 'Song'), found: song('Some Artist', `Song (${q})`), expect: { repoint: 'unsure', dedup: 'yes' },
  })),
  { from: '#264', wanted: song('Some Artist', 'Song'), found: song('Some Artist', 'Song (Album Version)'), expect: yes },
];

/** The playlist import (`calculateMatchScore`), from its tests: Spotify's title against the library's. */
export const IMPORT: Fixture[] = [
  { from: '#131', wanted: song('Cloonee', 'Good Girl'), found: song('Cloonee', 'Cloonee & Prospa - Good Girl (ft. Tristan Henry)'), expect: yes },
  { from: '#131', wanted: song('saysaysay', 'Nightfall (feat. saysaysay) [Extended Mix]'), found: song('saysaysay', 'Nightfall (extended mix)'), expect: yes },
  { from: 'import', wanted: song('JID', 'Surround Sound (KAYTRANADA Remix)'), found: song('JID', 'Surround Sound (feat. 21 Savage & Baby Tate)'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: 'import', wanted: song('Gorillaz;Kali Uchis', "She's My Collar (feat. Kali Uchis)"), found: song('Gorillaz', "She's My Collar"), expect: yes },
  { from: 'import', wanted: song('DJ Jazzy Jeff;Jazzyfatnastees;The Roots', 'The Next Movement'), found: song('The Roots', 'The Next Movement'), expect: yes },
  { from: 'import', wanted: song('Tchami;Stacey Barthe;Oliverse', 'After Life - Oliverse Remix'), found: song('Tchami', 'After Life (Oliverse remix)'), expect: yes },
  { from: 'import', wanted: song('Offset;Gunna', 'Wild Wild West (feat. Gunna)'), found: song('Offset', 'Wild Wild West'), expect: yes },
  { from: 'import', wanted: song('ScHoolboy Q;2 Chainz;Saudi', 'X (with 2 Chainz & Saudi)'), found: song('ScHoolboy Q, 2 Chainz, Saudi', 'X'), expect: yes },
  { from: 'import', wanted: song('Chris Lake;Alexis Roberts', 'Turn off the Lights (feat. Alexis Roberts)'), found: song('Chris Lake', 'Turn off the Lights'), expect: yes },
  { from: 'import', wanted: song('Chris Lake;Alexis Roberts', 'Turn off the Lights (feat. Alexis Roberts)'), found: song('Chris Lake', 'Turn off the Lights (Cages remix)'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: 'import', wanted: song('Tornillo', 'Morena', 200, 'Morena'), found: song('Panache Savage & X-Tayler', 'Morena', 201, 'Morena'), expect: no },
  { from: 'import', wanted: song('sophie meiers;Ben Beal', 'Smile', 200, 'Smile'), found: song('nohidea.', 'Smile', 201, 'Smile'), expect: no },
  { from: 'import', wanted: song('Slightly Stoopid;Angela', 'Mona June (feat. Angela Hunte)', 200, 'Same Album'), found: song('Slightly Stoopid', 'Mona Lisa', 201, 'Same Album'), expect: no },
  { from: 'import', wanted: song('The Alchemist;Earl Sweatshirt', 'E. Coli (feat. Earl Sweatshirt)', 200, 'Same Album'), found: song('The Alchemist', 'E Coli (instrumental)', 201, 'Same Album'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: 'import', wanted: song('TYNAN;Kompany', 'Extraterrestrial', 200, 'Same Album'), found: song('TYNAN', 'Extraterrestrial (VIP)', 201, 'Same Album'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: 'import', wanted: song('Mos Def', 'Ms. Fat Booty', 300, 'Black on Both Sides'), found: song('Yasiin Bey', 'Ms. Fat Booty', 301, 'Black on Both Sides'), expect: yes },
  { from: 'import', wanted: song('Jimi Hendrix', 'Castles Made of Sand', 300, 'Axis: Bold as Love'), found: song('The Jimi Hendrix Experience', 'Castles Made of Sand', 301, 'Axis: Bold As Love'), expect: yes },
  { from: 'import', wanted: song('Artist', 'Everlong - Acoustic Version'), found: song('Artist', 'Everlong (acoustic)'), expect: yes },
  { from: 'import', wanted: song('Artist', 'Cream On Chrome - Single Edit'), found: song('Artist', 'Cream on Chrome'), expect: { repoint: 'unsure', dedup: 'yes' } },
  { from: 'import', wanted: song('Artist', 'Early In The Morning - 12" Version'), found: song('Artist', 'Early in the Morning'), expect: { repoint: 'unsure', dedup: 'yes' } },
  { from: 'import', wanted: song('Artist', '2am'), found: song('Artist', '2 AM'), expect: yes },
  { from: 'import', wanted: song('Artist', 'UFO'), found: song('Artist', 'U.F.O.'), expect: yes },
  { from: 'import', wanted: song('Offset;Gunna', 'Wild Wild West (feat. Gunna)'), found: song('Gunna', 'Pushin P'), expect: no },
  { from: 'import', wanted: song('Aminé', 'CANTU', undefined, 'ONEPOINTFIVE'), found: song('Aminé', 'Aminé - CANTU (Audio)'), expect: yes },
  { from: 'import', wanted: song('Fazer', 'Wasi'), found: song('Fazer', 'Fazer - Wasi (Official Video)'), expect: yes },
  { from: 'import', wanted: song('Devvy Dub', 'Kinda Like You'), found: song('Devvy Dub', 'Devvy Dub - Kinda Like You (Official Visualizer)'), expect: yes },
  { from: 'import', wanted: song('DaNamesLB', 'HeadRight'), found: song('DaNamesLB', 'DaNamesLB: "HeadRight" (Prod. by 46 Brock)'), expect: yes },
  { from: 'import', wanted: song('dirty brunette', 'sidekick'), found: song('dirtybrunetteVEVO', 'dirty brunette - sidekick'), expect: yes },
  { from: 'import', wanted: song('Christian Löffler;Mohna', 'Haul (feat. Mohna) - Mixed'), found: song('Christian Löffler', 'Haul'), expect: { repoint: 'unsure', dedup: 'yes' } },
  {
    from: 'import',
    wanted: song('Beast Coast;Joey Bada$$;Flatbush Zombies;Erick the Architect', 'Snow In The Stadium (feat. Erick The Architect, Meechy Darko, Kirk Knight, CJ Fly & Issa Gold)'),
    found: song('FlatbushZombies TV', 'Beast Coast - "Snow In The Stadium" (Produced by Erick The Architect)'),
    expect: { repoint: 'unsure', dedup: 'yes' },
  },
  { from: 'import', wanted: song('NITTI;Dr. Fresch', 'Cold Day in Hell', 144), found: song('Nitti Gritti', 'Cold Day in Hell', 145), expect: yes },
  { from: 'import', wanted: song('NITTI;Dr. Fresch', 'Cold Day in Hell'), found: song('Nitti Gritti', 'Cold Day in Hell'), expect: { repoint: 'unsure', dedup: 'unsure' } },
  { from: 'import', wanted: song('Tay GMBO', 'I MIGHT', 150), found: song('Tay Zonday', 'I MIGHT', 210), expect: no },
  { from: 'import', wanted: song('Garth Brooks', 'The Thunder Rolls - Live'), found: song('Garth Brooks', 'The Thunder Rolls'), expect: { repoint: 'unsure', dedup: 'unsure' } },
];

/** What MeTube downloaded (`verifyDownload`, `itemLikelyMatchesTrack`), from the fallback's tests. */
export const VIDEOS: Fixture[] = [
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Sun Room - Insincere (Official Video)'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Insincere by Sun Room'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Sun Room - Insincere.mp3'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Sun Room - Insincere [Official Audio].mp3'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Top 50 Summer House Mix 2024'), expect: { verify: 'no', detect: 'no' } },
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Sun Room - Cadillac (Live)'), expect: { verify: 'no', detect: 'no' } },
  { from: '#145', wanted: song('Sun Room', 'Insincere'), found: video('Sun Room - Insincere (Live at KEXP)'), expect: { verify: 'unsure', detect: 'yes' } },
  // Half of the words is enough to pick it up, not to keep it
  { from: '#164', wanted: song('Phil Odd', 'ur lovin'), found: video("Phil Collins - Some Of Your Lovin' (Official Audio)"), expect: { verify: 'no', detect: 'yes' } },
  { from: '#164', wanted: song('Phil Odd', 'ur lovin'), found: video("Phil Collins • Some Of Your Lovin' (Official Audio)"), expect: { verify: 'no', detect: 'yes' } },
  { from: '#164', wanted: song('Phil Odd', 'ur lovin'), found: video('Phil Collins - ur lovin'), expect: { verify: 'no', detect: 'yes' } },
  { from: '#164', wanted: song('bad tuner', 'all my feelings'), found: video('tuner - all my feelings'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#164', wanted: song('CREAM SODA', 'VIBY'), found: video('soda - VIBY (Official Video)'), expect: { verify: 'yes', detect: 'yes' } },
  ...['Little Mix - Touch', 'Little Mix • Touch', 'Little Mix / Touch', 'Little Mix ~ Touch', 'Little Mix Touch', 'Little Mix "Touch" (Official Video)'].map((title): Fixture => ({
    from: '#145', wanted: song('Nick Howe', 'Touch'), found: video(title), expect: { verify: 'no', detect: 'no' },
  })),
  ...['Little Mix - Touch', 'Little Mix • Touch', 'Little Mix Touch', 'Little Mix "Touch" (Official Video)'].map((title): Fixture => ({
    from: '#145', wanted: song('Little Mix', 'Touch'), found: video(title), expect: { verify: 'yes', detect: 'yes' },
  })),
  ...['Touch (Official Video)', 'Touch - Official Music Video', 'Touch [Official Audio]', 'Touch (Lyrics)', 'Touch'].map((title): Fixture => ({
    from: '#145', wanted: song('Nick Howe', 'Touch'), found: video(title), expect: { verify: 'unsure', detect: 'unsure' },
  })),
  { from: '#145', wanted: song('Britney Spears', 'Toxic'), found: video('Top 100 Pop Hits Toxic Umbrella Believe'), expect: { verify: 'no', detect: 'no' } },
  { from: '#206', wanted: song('UBEL', 'Нормальная музыка'), found: video('Нормальная музыка (Single Version)'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#206', wanted: song('UBEL', 'Нормальная музыка'), found: video('Совершенно другая песня'), expect: { verify: 'no', detect: 'no' } },
  { from: '#206', wanted: song('UBEL', 'Нормальная музыка целиком'), found: video('Нормальная музыка'), expect: { verify: 'no', detect: 'no' } },
  { from: '#206', wanted: song('UBEL', 'Нормальная музыка'), found: video('Нормальная музыка feat Someone Else'), expect: { verify: 'unsure', detect: 'unsure' } },
  { from: '#233', wanted: song('camo mane', 'A Comfortable Place To Hide'), found: video('A Comfortable Place To Hide'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#208', wanted: song('camo mane', 'A Comfortable Place To Hide'), found: video('A Comfortable Place To Hide (Live)'), expect: { verify: 'no', detect: 'no' } },
  { from: '#233', wanted: song('Coloray', 'Momentary Bliss'), found: video('MOMENTARY BLISS'), expect: { verify: 'unsure', detect: 'unsure' } },
  { from: '#208', wanted: song('Golomb', 'Be Here Now (Final AF FRFR) - Wishy Remix'), found: video('Be Here Now (Final AF FRFR) (Wishy Remix)'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#233', wanted: song('Jennifer Touch', 'Attic'), found: video('Jennifer Touch - Attic (Official Video)'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Wax Motif;Taiki Nulight;Scrufizzer', 'Skank N Flex (with Scrufizzer)'), found: video('Wax Motif & Taiki Nulight - Skank n Flex ft. Scrufizzer'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Kumarion;STUCA', 'Got Bounce'), found: video('Kumarion & STUCA - Got Bounce'), expect: { verify: 'yes', detect: 'yes' } },
  { from: '#145', wanted: song('Kumarion', 'Got Bounce'), found: video('Some Other Artist - A Totally Different Song'), expect: { verify: 'no', detect: 'no' } },
];

export const ALL_FIXTURES: Fixture[] = [
  ...MISSES_255, ...FALSE_MATCHES_255, ...RETAGGED_255, ...MISSES_652, ...LIBRARY_220, ...LIDARR_205,
  ...OTHER_SCRIPTS, ...LIBRARY_FALLBACK, ...IMPORT, ...VIDEOS,
];

/** The words that Navidrome keeps of a text: no case, accents, quotes, brackets or commas. */
const indexed = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/["'\u2018\u2019\u201C\u201D()[\]{}\u3010\u3011,]/g, '')
    .split(/[\s/]+/)
    .map((w) => w.replace(/[.!?:;]+$/, ''))
    .filter(Boolean);

/** Navidrome's search3: every word that is asked for must be in the song's title, artist or album. */
export function foundBySearch3(query: string, found: SongFacts): boolean {
  const all = new Set(indexed([found.title, found.artist, found.album].filter(Boolean).join(' ')));
  const asked = indexed(query);
  return asked.length > 0 && asked.every((w) => all.has(w));
}
