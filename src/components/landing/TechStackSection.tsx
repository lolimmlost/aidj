import { Atom, FileCode2, Wind, Database, Droplets, Layers, type LucideIcon } from 'lucide-react';

const techStack: { name: string; icon: LucideIcon }[] = [
  { name: 'React 19', icon: Atom },
  { name: 'TypeScript', icon: FileCode2 },
  { name: 'Tailwind v4', icon: Wind },
  { name: 'PostgreSQL', icon: Database },
  { name: 'Drizzle ORM', icon: Droplets },
  { name: 'shadcn/ui', icon: Layers },
];

export default function TechStackSection() {
  return (
    <section className="relative px-4 py-10 sm:py-14">
      <div className="glass-surface mx-auto max-w-5xl rounded-[24px] px-4 py-5 sm:px-6">
        <p className="mb-4 text-center font-accent text-[11px] font-bold uppercase text-muted-foreground" style={{ letterSpacing: '0.28em' }}>
          Built with
        </p>
        <ul className="flex flex-wrap justify-center gap-2 stagger-children">
          {techStack.map(({ name, icon: Icon }) => (
            <li key={name} className="glass-flat inline-flex h-9 items-center gap-2 rounded-full px-4 text-sm font-medium">
              <Icon className="size-4 text-muted-foreground" />
              {name}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
