import { describe, it, expect } from 'vitest';
import {
  csvSourceLabel,
  detectCsvSource,
  looksLikeCSV,
  parseCsvHeaders,
} from '../playlist-csv';
import { parseCSV } from '../../services/playlist-export';

const EXPORTIFY_HEADER =
  'Track URI,Track Name,Album Name,Artist Name(s),Release Date,Duration (ms),Popularity,Danceability,Energy';
const CHOSIC_HEADER = 'Title,Artist,Album,Spotify URL';
// The header from #212. The server's column map has no "song title" alias, so
// detection and labels are checked for it, and the server round trip below
// uses PARSEABLE_GENERIC_HEADER, the same 6-column shape with a "title" column.
const GENERIC_HEADER = 'Song Title,Artist,Album,Year,Label,Length';
const PARSEABLE_GENERIC_HEADER = 'Title,Artist,Album,Year,Label,Length';

// The label the import dialog shows, built the way the dialog builds it
const clientLabel = (headerLine: string) =>
  csvSourceLabel(detectCsvSource(parseCsvHeaders(headerLine)));

describe('looksLikeCSV', () => {
  it.each([EXPORTIFY_HEADER, CHOSIC_HEADER, GENERIC_HEADER])('accepts %s', header => {
    expect(looksLikeCSV(`${header}\nrow`)).toBe(true);
  });

  it('rejects text with no track/title and artist header', () => {
    expect(looksLikeCSV('just some notes\nmore notes')).toBe(false);
  });
});

describe('parseCsvHeaders', () => {
  it('lower-cases and trims each column, honouring quotes', () => {
    expect(parseCsvHeaders(' Title , "Artist, Main" ,Album')).toEqual(['title', 'artist, main', 'album']);
  });
});

describe('detectCsvSource', () => {
  it('recognizes Exportify', () => {
    expect(detectCsvSource(parseCsvHeaders(EXPORTIFY_HEADER))).toBe('spotify_exportify');
    expect(clientLabel(EXPORTIFY_HEADER)).toBe('Spotify');
  });

  it('recognizes Chosic', () => {
    expect(detectCsvSource(parseCsvHeaders(CHOSIC_HEADER))).toBe('chosic');
    expect(clientLabel(CHOSIC_HEADER)).toBe('Chosic');
  });

  it('treats the 6-column generic headers as generic, not Chosic', () => {
    for (const header of [GENERIC_HEADER, PARSEABLE_GENERIC_HEADER]) {
      expect(detectCsvSource(parseCsvHeaders(header))).toBe('generic');
      expect(clientLabel(header)).toBe('Spotify');
    }
  });
});

describe('client label matches what the server writes (#212)', () => {
  const rows: Record<string, string> = {
    [EXPORTIFY_HEADER]: 'spotify:track:5IlRYF58hRv5E0D2fykZXX,"August Dub","August Dub","Sharam",2015-09-18,219047,0,0.668,0.759',
    [CHOSIC_HEADER]: '"The Impostor","AiramFM","The Impostor",https://open.spotify.com/track/4giXujhQsXo9f41u7MPIhI',
    [PARSEABLE_GENERIC_HEADER]: '"Some Song","Some Artist","Some Album",2020,"Some Label",3:30',
  };

  it.each(Object.keys(rows))('%s', header => {
    const server = parseCSV(`${header}\n${rows[header]}`);
    expect(server.playlist.description).toBe(`Imported from ${clientLabel(header)} CSV (1 tracks)`);
  });
});
