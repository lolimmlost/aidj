import { Brain, Disc3, BarChart3, Layers, Sparkles, Shield, type LucideIcon } from 'lucide-react';
import { SectionHead } from './SectionHead';

interface Feature {
  icon: LucideIcon;
  title: string;
  description: string;
  /** icon colour and the tint glowing in the card's corner */
  tint: string;
}

const features: Feature[] = [
  {
    icon: Brain,
    title: 'AI DJ Engine',
    description:
      'Multi-provider LLM support with compound scoring. Play history, similarity, genre matching, and artist fatigue all factor into every recommendation.',
    tint: 'oklch(0.62 0.22 290)',
  },
  {
    icon: Disc3,
    title: 'Dual-Deck Crossfade',
    description:
      'Gapless transitions between tracks with a real crossfade engine. 10 built-in audio visualizers from bars to particle starfields.',
    tint: 'oklch(0.72 0.13 205)',
  },
  {
    icon: BarChart3,
    title: 'Music Identity',
    description:
      'Spotify Wrapped-style analytics on demand. Listening patterns, mood profiles, decade breakdowns, and shareable identity cards.',
    tint: 'oklch(0.68 0.2 350)',
  },
  {
    icon: Layers,
    title: 'Smart Playlists',
    description:
      'Rule-based smart playlists, drag-and-drop editing, collaborative playlists with real-time suggestions, and Navidrome two-way sync.',
    tint: 'oklch(0.72 0.16 160)',
  },
  {
    icon: Sparkles,
    title: 'Discovery Feed',
    description:
      'Background discovery finds new music while you listen. Accept, skip, or save — the engine learns your taste with every interaction.',
    tint: 'oklch(0.78 0.15 75)',
  },
  {
    icon: Shield,
    title: 'Self-Hosted & Private',
    description:
      'Your Navidrome library, your PostgreSQL database, your local AI. No data leaves your network unless you choose to connect Last.fm.',
    tint: 'oklch(0.62 0.22 290)',
  },
];

export default function FeaturesSection() {
  return (
    <section id="features" className="relative scroll-mt-8 px-4 py-20 sm:py-28">
      <div className="mx-auto max-w-6xl">
        <SectionHead eyebrow="A complete music platform, not just a player" title="Everything your music" accent="deserves" />

        <div className="grid grid-cols-1 gap-3 stagger-children md:grid-cols-2 md:gap-4 lg:grid-cols-3">
          {features.map(({ icon: Icon, title, description, tint }) => (
            <div key={title} className="glass-surface relative overflow-hidden rounded-[20px] p-5 sm:p-6">
              <div aria-hidden className="pointer-events-none absolute -right-10 -top-10 size-32 rounded-full opacity-30 blur-2xl" style={{ background: tint }} />
              <span className="glass-flat relative mb-4 grid size-11 place-items-center rounded-xl" style={{ color: tint }}>
                <Icon className="size-[22px]" />
              </span>
              <h3 className="relative mb-1.5 font-display text-[17px] font-bold tracking-[-0.01em]">{title}</h3>
              <p className="relative text-sm leading-relaxed text-muted-foreground">{description}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
