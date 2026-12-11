import { useMemo } from 'react';
import { ArrowRight, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { timelineFromEntries } from '@/lib/dj-lab/timeline';
import { demoSetEntries, type DemoLabSet } from '@/lib/demo/lab-set';
import { TimelineStrip } from './SetTimeline';

/** The public demo's way in: a ready-made set with its transitions laid out, one tap to play. */
export function DemoSetCard({ set, onPlay }: { set: DemoLabSet; onPlay: () => void }) {
  const timeline = useMemo(() => timelineFromEntries(demoSetEntries(set), set.setBpm, true), [set]);
  const planned = timeline.items.filter((i) => i.planned).length;
  return (
    <Card className="space-y-4 overflow-hidden p-4">
      <div className="space-y-1.5">
        <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-primary uppercase">Demo set · {set.setBpm} BPM</p>
        <h2 className="font-display text-xl leading-7 font-bold tracking-[-0.02em]">Hear the Lab mix a set</h2>
        <p className="text-sm text-muted-foreground">
          {set.tracks.length} tracks, beat-matched live in your browser. {planned} transitions are planned in advance: watch each one
          lock, mix and hand over on the timeline. When the last track ends, the set mixes back into the first.
        </p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <Button size="lg" className="demo-cta-glow group w-full sm:w-auto" onClick={onPlay}>
          <Play className="fill-current" />
          Play the demo set
          <ArrowRight className="transition-transform duration-200 group-hover:translate-x-1" />
        </Button>
        <p className="text-center text-xs font-medium text-primary sm:text-left">Turn your sound on and tap to start the mix</p>
      </div>
      <TimelineStrip timeline={timeline} title="Running order" />
    </Card>
  );
}
