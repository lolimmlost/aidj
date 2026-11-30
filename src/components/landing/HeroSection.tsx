import { Disc3, ArrowRight, ChevronDown, Lock, Server, Music } from 'lucide-react';
import { Link } from '@tanstack/react-router';

const POINTS = [
  { icon: Server, text: 'Self-hosted' },
  { icon: Lock, text: 'Private' },
  { icon: Music, text: 'Your music, your rules' },
];

export default function HeroSection() {
  return (
    <section className="relative flex min-h-svh flex-col items-center justify-center px-4 pb-16 pt-[calc(env(safe-area-inset-top)+4rem)]">
      <div className="relative mx-auto flex max-w-4xl flex-col items-center text-center">
        {/* Spinning disc on a frosted puck */}
        <div className="glass-surface relative mb-8 grid size-28 place-items-center rounded-full sm:size-36">
          <div className="absolute inset-3 rounded-full bg-primary/25 blur-2xl animate-pulse-glow" />
          <Disc3 className="relative size-16 text-primary animate-spin-slow sm:size-20" strokeWidth={1.5} />
        </div>

        {/* Eyebrow — Syne 700 uppercase 0.32em, the brand-mark spec */}
        <p
          className="mb-3 font-accent text-[11px] font-bold uppercase text-muted-foreground animate-fade-up sm:text-sm"
          style={{ letterSpacing: '0.32em' }}
        >
          Your library, mixed
        </p>

        {/* Wordmark — Unbounded 900 "AI", Syne italic 800 "DJ" */}
        <h1 className="mb-5 text-6xl leading-none animate-fade-up sm:text-7xl lg:text-8xl">
          <span className="text-gradient-brand">
            <span className="font-brand font-black tracking-[-0.045em]">AI</span>
            <span className="font-accent font-extrabold italic">DJ</span>
          </span>
        </h1>

        <p
          className="mb-8 max-w-xl font-display text-2xl font-bold leading-tight tracking-[-0.02em] animate-fade-up sm:text-3xl"
          style={{ animationDelay: '100ms' }}
        >
          Your AI-powered music command center
        </p>

        <div className="flex flex-col items-center gap-3 animate-fade-up sm:flex-row" style={{ animationDelay: '200ms' }}>
          <Link
            to="/login"
            className="inline-flex h-12 items-center gap-2 rounded-full bg-primary px-7 text-base font-semibold text-primary-foreground shadow-[0_10px_30px_color-mix(in_oklch,var(--primary)_45%,transparent)] transition-transform active:scale-[0.98] sm:text-lg"
          >
            Get Started
            <ArrowRight className="size-5" />
          </Link>
          <a href="#features" className="glass-surface inline-flex h-12 items-center rounded-full px-6 text-base font-semibold">
            See what it does
          </a>
        </div>

        <ul className="mt-8 flex flex-wrap justify-center gap-2 animate-fade-up" style={{ animationDelay: '300ms' }}>
          {POINTS.map(({ icon: Icon, text }) => (
            <li key={text} className="glass-flat inline-flex h-9 items-center gap-2 rounded-full px-4 text-sm font-medium text-muted-foreground">
              <Icon className="size-4 text-primary" />
              {text}
            </li>
          ))}
        </ul>

        {/* in flow, so it never sits on the chips on short phones */}
        <a href="#features" aria-label="Scroll to features" className="glass-flat mt-10 grid size-10 place-items-center rounded-full animate-bounce-subtle">
          <ChevronDown className="size-5 text-muted-foreground" />
        </a>
      </div>
    </section>
  );
}
