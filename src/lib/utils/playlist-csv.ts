/**
 * CSV playlist detection shared by the server import service and the import
 * dialog. Client-safe: no db or server imports. Keep every CSV header rule
 * here, so a new export format is one edit instead of one per copy (#212).
 */

/**
 * CSV source, inferred from header shape. It drives only the playlist
 * label ("Imported from Chosic CSV" / "Imported from Spotify CSV"). It does
 * not set the playlist's or the songs' platform: the parsed playlist is always
 * tagged `spotify`, and a song gets a platform only when its URI matches a
 * Spotify track ID.
 */
export type CsvSource = 'chosic' | 'spotify_exportify' | 'generic';

/**
 * Parse a single CSV row, handling quoted fields with commas
 */
export function parseCSVRow(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        // Escaped quote
        current += '"';
        i++;
      } else {
        // Toggle quote mode
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  // Don't forget the last field
  result.push(current);

  return result;
}

/**
 * Turn a CSV header line into the lower-cased, trimmed column names that
 * `detectCsvSource` and the CSV parser match against.
 */
export function parseCsvHeaders(headerLine: string): string[] {
  return parseCSVRow(headerLine).map(h => h.toLowerCase().trim());
}

/**
 * Detect if content looks like CSV (Spotify Exportify or Chosic playlist export)
 */
export function looksLikeCSV(content: string): boolean {
  const firstLine = content.split(/\r?\n/)[0]?.toLowerCase() || '';
  return (
    (firstLine.includes('track') && firstLine.includes('artist')) ||
    firstLine.includes('track uri') ||
    firstLine.includes('track name') ||
    // Chosic's export header has no "track" word: Title,Artist,Album,Spotify URL
    (firstLine.includes('title') && firstLine.includes('artist'))
  );
}

/**
 * Detect which tool produced a playlist CSV, from its parsed header row alone
 * (see `parseCsvHeaders`).
 * - Chosic's playlist export/analyzer: `Title,Artist,Album,Spotify URL` (minimal, no audio-feature columns)
 * - Exportify (Spotify): `Track URI,Track Name,Album Name,Artist Name(s),...,Danceability,Energy,...`
 */
export function detectCsvSource(headers: string[]): CsvSource {
  const has = (name: string) => headers.includes(name);
  if (has('track uri') || has('danceability') || has('track name')) {
    return 'spotify_exportify';
  }
  if (has('title') && has('artist') && (has('spotify url') || headers.length <= 5)) {
    return 'chosic';
  }
  return 'generic';
}

/**
 * The provenance label shown on the confirmation screen and written into the
 * imported playlist's description.
 */
export function csvSourceLabel(source: CsvSource): 'Chosic' | 'Spotify' {
  return source === 'chosic' ? 'Chosic' : 'Spotify';
}
