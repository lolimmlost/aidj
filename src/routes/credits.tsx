import { createFileRoute, Link } from '@tanstack/react-router';
import credits from '~/lib/demo/credits.json';

/** Music credits for the public demo library: every track is a TOPSHELF BEATZ original. */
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
        Every track in the AIDJ demo is an original TOPSHELF BEATZ beat.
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
    </main>
  );
}
