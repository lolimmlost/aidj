import { Music, Database, Radio, Download, Youtube, Brain, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SectionHead } from './SectionHead';

interface Integration {
  name: string;
  description: string;
  icon: LucideIcon;
  required: boolean;
  tint: string;
}

const integrations: Integration[] = [
  { name: 'Navidrome', description: 'Music library & streaming', icon: Music, required: true, tint: 'oklch(0.72 0.13 205)' },
  { name: 'PostgreSQL', description: 'Application database', icon: Database, required: true, tint: 'oklch(0.62 0.22 290)' },
  { name: 'Last.fm', description: 'Scrobbling & similar tracks', icon: Radio, required: false, tint: 'oklch(0.68 0.2 350)' },
  { name: 'Lidarr', description: 'Music acquisition', icon: Download, required: false, tint: 'oklch(0.72 0.16 160)' },
  { name: 'MeTube', description: 'YouTube audio downloads', icon: Youtube, required: false, tint: 'oklch(0.78 0.15 75)' },
  { name: 'Ollama / LLM', description: 'AI DJ recommendations', icon: Brain, required: false, tint: 'oklch(0.62 0.22 290)' },
];

export default function IntegrationsSection() {
  return (
    <section className="relative px-4 py-20 sm:py-28">
      <div className="mx-auto max-w-5xl">
        <SectionHead eyebrow="Seamless connections" title="Plays well with" accent="others" />

        <div className="grid grid-cols-1 gap-3 stagger-children sm:grid-cols-2 lg:grid-cols-3 lg:gap-4">
          {integrations.map(({ name, description, icon: Icon, required, tint }) => (
            <div key={name} className="glass-surface flex items-center gap-4 rounded-[20px] p-4 sm:p-5">
              <span className="glass-flat grid size-11 shrink-0 place-items-center rounded-xl" style={{ color: tint }}>
                <Icon className="size-[22px]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold">{name}</span>
                <span className="block text-[13px] leading-snug text-muted-foreground">{description}</span>
              </span>
              {/* chip: required = solid pill, optional = glass (the glass chip rule) */}
              <span
                className={cn(
                  'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold',
                  required ? 'bg-foreground text-background' : 'glass-flat text-muted-foreground',
                )}
              >
                {required ? 'Required' : 'Optional'}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
