/** Admin > Fix tags: say what each song really is, then open all the choices in MusicBrainz Picard, which saves them. */
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { LibrarySong, TagMatch, TagPick } from '@/lib/services/tag-fix';
import { SongRow } from './SongRow';

const ROOT_KEY = 'aidj-picard-music-folder';
const savedRoot = () => (typeof window === 'undefined' ? '' : window.localStorage.getItem(ROOT_KEY) ?? '');

export async function ask(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`/api/admin/${path}`, { credentials: 'include', ...init });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? `The server refused this (${res.status}).`);
  return res;
}
const get = async <T,>(params: Record<string, string>): Promise<T> => (await (await ask(`tags?${new URLSearchParams(params)}`)).json()).data;

export const length = (s: number) => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}` : '');
export const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');

export interface Now { album: string; genre: string; year: string }
/** `source: 'you'` is what was typed. */
export type Choice = Omit<TagMatch, 'source'> & { source: TagMatch['source'] | 'you' };
const typed = (artist: string, title: string, { album, genre, year }: Now): Choice => ({ source: 'you', artist, title, albumArtist: '', album: album.trim(), date: year.trim(), genre: genre.trim(), duration: 0, sure: false, link: `${artist}\n${title}` });
export const pickOf = (songId: string, { title, artist, albumArtist, album, date, genre, isrc, recordingId, releaseId }: Choice): TagPick => ({ songId, title, artist, albumArtist, album, date, genre, isrc, recordingId, releaseId });

/** With `now`, the song's other tags, a tap saves right away, instead of picking it for the file. */
export function Matches({ song, chosen, onPick, now, busy }: { song: Pick<LibrarySong, 'search' | 'duration'>; chosen?: Choice; onPick: (m: Choice) => void; now?: Now; busy?: boolean }) {
  const [rest, setRest] = useState<Now>(now ?? { album: '', genre: '', year: '' });
  const [verb, done] = now ? ['Save', 'Saved'] : ['Pick', 'Picked'];
  const [artist, setArtist] = useState(song.search.artist);
  const [title, setTitle] = useState(song.search.title);
  const [wanted, setWanted] = useState(song.search);
  const found = useQuery({
    queryKey: ['tag-matches', wanted, song.duration],
    queryFn: () => get<{ matches: TagMatch[]; silent: string[] }>({ ...wanted, duration: String(song.duration) }),
    staleTime: Infinity,
    retry: false,
  });
  return (
    <div className="px-4 sm:px-6 pb-4 space-y-3">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (title.trim()) setWanted({ artist: artist.trim(), title: title.trim() }); }}>
        <Input className="flex-1 min-w-36" aria-label="Artist to look for" placeholder="Artist" value={artist} onChange={(e) => setArtist(e.target.value)} />
        <Input className="flex-1 min-w-36" aria-label="Title to look for" placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
        {now && (['album', 'genre', 'year'] as const).map((k) => (
          <Input key={k} className={k === 'album' ? 'flex-1 min-w-36' : 'w-28'} aria-label={`${k[0].toUpperCase()}${k.slice(1)}`} placeholder={`${k[0].toUpperCase()}${k.slice(1)}`} value={rest[k]} onChange={(e) => setRest({ ...rest, [k]: e.target.value })} />
        ))}
        <Button type="submit" variant="outline">Look again</Button>
        <Button type="button" variant="outline" disabled={busy || !artist.trim() || !title.trim()} onClick={() => onPick(typed(artist.trim(), title.trim(), rest))}>{now ? 'Save what I typed' : 'Use what I typed'}</Button>
      </form>
      {found.isPending && <p role="status" className="text-sm text-muted-foreground">Looking… MusicBrainz can take 15 seconds.</p>}
      {found.error && <p role="alert" className="text-sm text-destructive">{found.error.message}</p>}
      {!!found.data?.silent.length && (
        <p role="alert" className="text-sm text-destructive">
          {found.data.silent.join(' and ')} didn&apos;t answer. <button type="button" className="underline" onClick={() => found.refetch()}>Try again</button>
        </p>
      )}
      {found.data?.matches.length === 0 && <p className="text-sm text-muted-foreground">Nothing found. Change the artist or title and look again, or use what you typed.</p>}
      <ul className="space-y-1">
        {found.data?.matches.map((m) => {
          const on = chosen?.link === m.link && chosen.source === m.source;
          return (
            <li key={m.source + m.link} className="flex items-center gap-3 text-sm">
              <span className="flex-1 min-w-0">
                <span className="block truncate">{m.artist} – {m.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {line(m.album, m.date.slice(0, 4), m.genre, length(m.duration))} · <a className="underline" href={m.link} target="_blank" rel="noreferrer">{m.source}</a>{m.sure && ' · fits'}
                </span>
              </span>
              <Button size="sm" variant={on ? 'default' : 'outline'} aria-pressed={on} disabled={busy} aria-label={`${on ? done : verb} ${m.artist} – ${m.title} from ${m.source}`} onClick={() => onPick(m)}>{on ? done : verb}</Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function FixTags() {
  const [words, setWords] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [picks, setPicks] = useState<Map<string, Choice>>(new Map());
  const [root, setRoot] = useState(savedRoot);
  const list = useQuery({ queryKey: ['tag-songs', q], queryFn: () => get<{ songs: LibrarySong[]; picard: boolean }>({ q }), refetchOnWindowFocus: false });
  const direct = !!list.data?.picard;

  const save = useMutation({
    mutationFn: async () => {
      const res = await ask('tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root, picks: [...picks].map(([id, m]) => pickOf(id, m)) }) });
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: `aidj-tags-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.mbps.gz` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      window.localStorage.setItem(ROOT_KEY, root);
      return Number(res.headers.get('X-Songs-Gone')) || 0;
    },
  });
  const pick = (id: string, m: Choice) => {
    save.reset();
    setPicks((now) => {
      const next = new Map(now);
      if (next.get(id)?.link === m.link) next.delete(id); else next.set(id, m);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      {list.data && !direct && <Card className="px-4 sm:px-6 py-4 space-y-3">
        <h2 className="font-semibold text-sm">{picks.size === 1 ? '1 song picked' : `${picks.size} songs picked`}</h2>
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <Input className="flex-1 min-w-52" aria-label="Your music folder, as Picard's computer sees it" placeholder="Music folder on Picard's computer, like /Volumes/music" value={root} onChange={(e) => setRoot(e.target.value)} required />
          <Button type="submit" disabled={!picks.size || save.isPending}>Get the Picard file</Button>
        </form>
        <p className="text-sm text-muted-foreground">
          Needs Picard 3. There: File &gt; Load Session, select the songs, check the new tags, Save. Don&apos;t press Scan or Lookup: those match again. Loading it closes what is open in Picard, so save that first. AIDJ changes no files itself.
        </p>
        {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
        {save.isSuccess && <p role="status" className="text-sm">The file is in your downloads.{save.data > 0 && ` ${save.data} of the songs left the library and are not in it.`}</p>}
      </Card>}

      <Card className="overflow-hidden">
        <h2 className="px-4 sm:px-6 pt-4 font-semibold text-sm">Your library</h2>
        <form className="flex gap-2 px-4 sm:px-6 py-4 border-b border-border" onSubmit={(e) => { e.preventDefault(); setOpen(null); setQ(words.trim()); }}>
          <Input type="search" aria-label="Find a song" placeholder="Find a song. Empty: the newest that need a look" value={words} onChange={(e) => setWords(e.target.value)} />
          <Button type="submit" variant="outline">Find</Button>
        </form>
        {list.isPending && <p role="status" className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">Loading…</p>}
        {list.error && <p role="alert" className="px-4 sm:px-6 py-4 text-sm text-destructive">{list.error.message}</p>}
        {list.data?.songs.length === 0 && <p className="px-4 sm:px-6 py-4 text-sm text-muted-foreground">{q ? 'No song has these words.' : 'The newest songs all look fine.'}</p>}
        <ul>
          {list.data?.songs.map((s) => {
            if (direct) return <SongRow key={s.id} which={{ songId: s.id }} heading={`${s.artist} – ${s.title}`} detail={line(s.album, s.year, length(s.duration), ...s.problems)} song={s} />;
            const m = picks.get(s.id);
            return (
              <li key={s.id} className="border-b border-border/50">
                <button type="button" className="w-full text-left px-4 sm:px-6 py-3 text-sm" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
                  <span className="block truncate">{s.artist} – {s.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{line(s.album, length(s.duration), ...s.problems)}</span>
                  {m && <span className="block truncate text-xs text-primary">Becomes: {m.artist} – {m.title} ({m.source})</span>}
                </button>
                {open === s.id && <Matches song={s} chosen={m} onPick={(x) => pick(s.id, x)} />}
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
