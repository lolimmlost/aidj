import { Link } from '@tanstack/react-router';
import { AudioWaveform, ChevronRight, FlaskConical, ListMusic, Radio, Sparkles, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { cn } from '~/lib/utils';
import { isDemoMode } from '~/lib/demo/demo-mode';

const KEY = 'aidj:demo-tour-dismissed';

/** Public demo only: the few things that make AIDJ different, each one tap away. */
export function DemoTour({ className }: { className?: string }) {
  // localStorage after mount: the server render shows it, a dismissed copy hides on hydrate
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    try {
      setHidden(localStorage.getItem(KEY) === '1');
    } catch {
      // no storage: always shown
    }
  }, []);
  if (!isDemoMode() || hidden) return null;
  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      // ignore
    }
  };

  return (
    <section aria-labelledby="demo-tour-title" className={cn('glass-surface relative rounded-[20px] p-4', className)}>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Hide the tour"
        className="absolute top-2 right-2 grid size-11 place-items-center rounded-full text-muted-foreground transition-colors duration-150 hover:text-foreground [-webkit-tap-highlight-color:transparent]"
      >
        <X className="size-4" />
      </button>
      <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-primary uppercase">Demo · start here</p>
      <h2 id="demo-tour-title" className="mt-1 pr-10 font-display text-[19px] leading-6 font-bold tracking-[-0.02em]">
        What makes AIDJ different
      </h2>
      <ul className="mt-3 divide-y divide-border/60">
        <Step to="/dj/lab" icon={<FlaskConical />} title="Hear a set mixed live">
          The Transition Lab beat-matches songs and plans every handover. Play the demo set and watch it on the timeline.
        </Step>
        <Step to="/settings" search={{ tab: 'ai-dj' }} icon={<Sparkles />} title="AI DJ is on">
          It keeps your queue going with songs that fit what's playing, and seeds picks through the queue, not just at the end.
        </Step>
        <Step to="/settings" search={{ tab: 'playback' }} icon={<AudioWaveform />} title="Songs blend, never stop">
          A 6-second crossfade is on, and smart transitions time each pair. Slide it from a hard cut to a long blend.
        </Step>
        <Step to="/library/search" icon={<Radio />} title="Radio from any song">
          Find a song, open ⋯ and pick Radio: a station built from how the song sounds, not just its genre tag.
        </Step>
        <Step to="/playlists" icon={<ListMusic />} title="TOPSHELF BEATZ">
          Every beat from Beat Tape Vol. 1 and Vol. 2 is in your playlists. Hit play, then skip around.
        </Step>
      </ul>
    </section>
  );
}

function Step({ to, search, icon, title, children }: { to: string; search?: Record<string, string>; icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <li>
      <Link
        to={to}
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the steps link to several routes
        search={search as any}
        className="group flex items-start gap-3 py-3 [-webkit-tap-highlight-color:transparent] first:pt-2"
      >
        <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-full bg-primary/10 text-primary [&_svg]:size-[18px]">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] leading-5 font-semibold">{title}</span>
          <span className="mt-0.5 block text-[13px] leading-[18px] text-muted-foreground">{children}</span>
        </span>
        <ChevronRight className="mt-2.5 size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.22,0.8,0.2,1)] group-hover:translate-x-1" />
      </Link>
    </li>
  );
}
