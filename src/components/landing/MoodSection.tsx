import { Coffee, Zap, PartyPopper, Brain, Sparkles, type LucideIcon } from 'lucide-react';
import { SectionHead } from './SectionHead';

interface MoodCardData {
  name: string;
  subtitle: string;
  icon: LucideIcon;
  songCount: number;
  /** two glow colours behind the frosted card */
  glow: [string, string];
}

const moods: MoodCardData[] = [
  { name: 'Chill', subtitle: 'Relax & unwind', icon: Coffee, songCount: 142, glow: ['oklch(0.72 0.13 205)', 'oklch(0.62 0.18 250)'] },
  { name: 'Energy', subtitle: 'Get moving', icon: Zap, songCount: 98, glow: ['oklch(0.8 0.16 75)', 'oklch(0.68 0.2 30)'] },
  { name: 'Party', subtitle: 'Dance all night', icon: PartyPopper, songCount: 127, glow: ['oklch(0.68 0.22 350)', 'oklch(0.6 0.24 300)'] },
  { name: 'Focus', subtitle: 'Deep work mode', icon: Brain, songCount: 86, glow: ['oklch(0.62 0.22 290)', 'oklch(0.5 0.2 265)'] },
  { name: 'Discover', subtitle: 'Find new gems', icon: Sparkles, songCount: 215, glow: ['oklch(0.74 0.16 160)', 'oklch(0.72 0.13 205)'] },
];

export default function MoodSection() {
  return (
    <section className="relative px-4 py-20 sm:py-28">
      <div className="mx-auto max-w-6xl">
        <SectionHead title="Set the" accent="mood" sub="Tap a mood to generate a playlist instantly" />

        {/* Sideways strip on phones (bleeds to the edge), five across on desktop */}
        <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 stagger-children [scrollbar-width:none] lg:mx-0 lg:grid lg:snap-none lg:grid-cols-5 lg:gap-4 lg:overflow-visible lg:px-0 [&::-webkit-scrollbar]:hidden">
          {moods.map(({ name, subtitle, icon: Icon, songCount, glow }) => (
            <div key={name} className="glass-surface relative w-[46vw] max-w-[200px] shrink-0 snap-center overflow-hidden rounded-[20px] p-5 lg:w-auto lg:max-w-none">
              <div aria-hidden className="pointer-events-none absolute -bottom-12 -left-10 size-36 rounded-full opacity-45 blur-2xl" style={{ background: glow[0] }} />
              <div aria-hidden className="pointer-events-none absolute -right-10 -top-10 size-28 rounded-full opacity-35 blur-2xl" style={{ background: glow[1] }} />
              <span className="relative mb-6 grid size-11 place-items-center rounded-xl text-white" style={{ background: `linear-gradient(135deg, ${glow[0]}, ${glow[1]})` }}>
                <Icon className="size-[22px]" />
              </span>
              <h3 className="relative font-display text-lg font-bold">{name}</h3>
              <p className="relative text-sm text-muted-foreground">{subtitle}</p>
              <p className="relative mt-3 text-xs font-medium text-muted-foreground">{songCount} songs</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
