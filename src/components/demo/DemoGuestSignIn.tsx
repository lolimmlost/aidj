import { Link } from '@tanstack/react-router';
import { ArrowRight, LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import { Button } from '~/components/ui/button';
import { isDemoMode } from '~/lib/demo/demo-mode';

/** Public demo only: one tap creates a throwaway guest account and opens the app. */
export function DemoGuestSignIn({ redirectUrl }: { redirectUrl?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!isDemoMode()) return null;

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/demo/guest', { method: 'POST', credentials: 'same-origin' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || 'Could not start the demo');
      }
      // the demo opens on the Transition Lab, unless a shared link brought the visitor here.
      // replace(), not href: Back from the Lab must leave the demo, not land on this sign-in page
      // (which stopped the music and offered a second guest account).
      window.location.replace(redirectUrl && redirectUrl !== '/dashboard' ? redirectUrl : '/dj/lab');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the demo');
      setBusy(false);
    }
  };

  return (
    <div className="mb-6 space-y-3 rounded-xl border border-border bg-muted/40 p-4">
      <p className="text-sm text-muted-foreground">
        Hear AIDJ's Transition Lab beat-match and mix a set, then explore the app. No sign-up: you get a guest account that is wiped after a day.
      </p>
      <Button type="button" size="lg" className="group w-full" onClick={start} disabled={busy}>
        {busy ? <LoaderCircle className="animate-spin" /> : null}
        {busy ? 'Starting the demo…' : 'Try the demo'}
        {!busy && <ArrowRight className="transition-transform duration-200 group-hover:translate-x-1" />}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        All music by TOPSHELF BEATZ.{' '}
        <Link to="/credits" className="underline underline-offset-4 hover:text-foreground">
          Credits
        </Link>
      </p>
    </div>
  );
}
