import { ArrowRight, Check, ExternalLink, Github } from 'lucide-react';
import { Link } from '@tanstack/react-router';

const REPO = 'https://github.com/lolimmlost/aidj';

export default function CTASection() {
  return (
    <section className="relative px-4 pb-[calc(env(safe-area-inset-bottom)+2.5rem)] pt-20 sm:pt-28">
      <div className="mx-auto max-w-3xl">
        <div className="glass-surface relative overflow-hidden rounded-[28px] p-8 text-center sm:p-12 lg:p-16">
          <div aria-hidden className="pointer-events-none absolute -left-16 -top-20 size-56 rounded-full bg-[oklch(0.55_0.24_285)] opacity-35 blur-3xl" />
          <div aria-hidden className="pointer-events-none absolute -bottom-20 -right-16 size-56 rounded-full bg-[oklch(0.65_0.22_340)] opacity-25 blur-3xl" />

          <h2 className="relative mb-5 font-display text-3xl font-extrabold tracking-[-0.03em] sm:text-4xl lg:text-5xl">
            Ready to take control of your <span className="text-gradient-brand">music</span>?
          </h2>

          <p className="relative mx-auto mb-8 max-w-xl text-lg text-muted-foreground">
            Open source. Self-hosted. Zero tracking. Join the growing community of music lovers who own their listening
            experience.
          </p>

          <Link
            to="/login"
            className="relative inline-flex h-12 items-center gap-2 rounded-full bg-primary px-7 text-base font-semibold text-primary-foreground shadow-[0_10px_30px_color-mix(in_oklch,var(--primary)_45%,transparent)] transition-transform active:scale-[0.98] sm:text-lg"
          >
            Get Started
            <ArrowRight className="size-5" />
          </Link>

          <ul className="relative mt-8 flex flex-wrap items-center justify-center gap-2">
            {['Open source', 'Self-hosted', 'Zero tracking'].map((t) => (
              <li key={t} className="glass-flat inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-sm font-medium text-muted-foreground">
                <Check className="size-4 text-primary" />
                {t}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <footer className="relative mt-12 text-center">
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
          <a
            href={`${REPO}/blob/main/LICENSE`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
          >
            MIT License
            <ExternalLink className="size-3" />
          </a>
          <span aria-hidden>•</span>
          <a href={REPO} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 transition-colors hover:text-foreground">
            <Github className="size-3.5" />
            Source on GitHub
          </a>
          <span aria-hidden>•</span>
          <span>Built with ♫ for music lovers</span>
        </div>
      </footer>
    </section>
  );
}
