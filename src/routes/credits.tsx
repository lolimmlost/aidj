import { createFileRoute, Link } from '@tanstack/react-router';
import { ExternalLink } from 'lucide-react';
import credits from '~/lib/demo/credits.json';

/**
 * Music credits for the public demo library. The Creative Commons Attribution licence asks for
 * the title, the artist, the licence and the source of every track, so all four are listed.
 */
export const Route = createFileRoute('/credits')({
  component: Credits,
  head: () => ({ meta: [{ title: 'Music credits · AIDJ demo' }] }),
});

function Credits() {
  return (
    <main className="mx-auto min-h-svh w-full max-w-3xl px-5 py-10">
      <Link to="/" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
        ← Back
      </Link>
      <h1 className="mt-4 text-3xl font-semibold tracking-tight">Music credits</h1>
      <p className="mt-2 text-muted-foreground">
        The AIDJ demo plays only music we are allowed to share. Thank you to every artist here.
      </p>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">Original beats</h2>
        <ul className="mt-3 space-y-1 text-sm">
          {credits.own.map((a) => (
            <li key={a.album}>
              <span className="font-medium">{a.artist}</span> — {a.album} ({a.year}, {a.tracks} tracks)
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-semibold">Creative Commons tracks</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          From <a className="underline underline-offset-4" href="https://ccmixter.org" target="_blank" rel="noreferrer">ccMixter</a>,
          used under Creative Commons Attribution licences. Unchanged except for the DJ crossfades AIDJ plays between songs.
        </p>
        <ul className="mt-4 divide-y divide-border text-sm">
          {credits.cc_by.map((t) => (
            <li key={t.source} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5">
              <span>
                <span className="font-medium">“{t.title}”</span> by {t.artist}
              </span>
              <span className="flex gap-3 text-muted-foreground">
                <a className="underline underline-offset-4 hover:text-foreground" href={t.licenseUrl} target="_blank" rel="noreferrer license">
                  {t.license}
                </a>
                <a className="inline-flex items-center gap-1 underline underline-offset-4 hover:text-foreground" href={t.source} target="_blank" rel="noreferrer">
                  Source <ExternalLink className="h-3 w-3" aria-hidden />
                </a>
              </span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
