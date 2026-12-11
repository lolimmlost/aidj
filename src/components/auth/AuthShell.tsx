import type { ReactNode } from "react";
import { AudioWaveform, Server, Sparkles } from "lucide-react";

/**
 * The signed-out pages (sign in, sign up, password reset, two-step): the brand glow, the
 * "your library, mixed" ridgelines from the link-preview image, the wordmark, and one frosted
 * card holding the page. Phones stack the wordmark over the card; wider screens put them side
 * by side.
 */
export function AuthShell({ children }: { children: ReactNode }) {
  return (
    <div className="glass-page glass-home relative min-h-svh overflow-hidden bg-background text-foreground">
      <AuthGlow />
      <Ridgelines className="pointer-events-none absolute inset-x-0 bottom-0 h-[34svh] w-full md:h-[26svh] md:opacity-80" />
      <div className="relative mx-auto grid min-h-svh w-full max-w-[1100px] content-center items-center gap-8 px-4 pb-[calc(env(safe-area-inset-bottom)+2rem)] pt-[calc(env(safe-area-inset-top)+2rem)] md:grid-cols-2 md:gap-12 md:px-10">
        <BrandPanel />
        <div className="auth-card glass-surface mx-auto w-full max-w-[420px] rounded-[28px] p-6 sm:p-8 md:mx-0 md:justify-self-end">
          {children}
        </div>
      </div>
    </div>
  );
}

function AuthGlow() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      <div className="absolute -left-24 -top-32 size-[420px] rounded-full bg-[oklch(0.55_0.24_285)] opacity-45 blur-[90px] dark:opacity-50" />
      <div className="absolute -right-32 top-1/4 size-[360px] rounded-full bg-[oklch(0.7_0.13_200)] opacity-30 blur-[90px] dark:opacity-25" />
      <div className="absolute bottom-0 left-1/3 size-[380px] rounded-full bg-[oklch(0.65_0.22_340)] opacity-20 blur-[100px]" />
    </div>
  );
}

const POINTS = [
  { icon: AudioWaveform, text: "Beat-matched crossfades between your own songs" },
  { icon: Sparkles, text: "An AI DJ that keeps the queue going" },
  { icon: Server, text: "Self-hosted, on your Navidrome library" },
];

function BrandPanel() {
  return (
    <div className="text-center md:text-left">
      <p className="font-accent text-[11px] font-bold uppercase text-muted-foreground md:text-xs" style={{ letterSpacing: "0.32em" }}>
        Your library, mixed
      </p>
      <p className="mt-2 text-5xl leading-none md:mt-3 md:text-7xl">
        <span className="text-gradient-brand">
          <span className="font-brand font-black tracking-[-0.045em]">AI</span>
          <span className="font-accent font-extrabold italic">DJ</span>
        </span>
      </p>
      <p className="mt-4 hidden font-display text-3xl font-bold leading-tight tracking-[-0.02em] md:block">
        Your own music,
        <br />
        mixed like a DJ.
      </p>
      <ul className="mt-6 hidden space-y-3 md:block">
        {POINTS.map(({ icon: Icon, text }) => (
          <li key={text} className="flex items-center gap-3 text-[15px] text-muted-foreground">
            <span className="glass-flat flex size-9 shrink-0 items-center justify-center rounded-xl">
              <Icon className="size-4 text-primary" />
            </span>
            {text}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Seeded, so the server and the browser draw the same lines (no hydration mismatch). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const W = 1200;
const LINES = 14;
const STEP = 12;

function ridgePaths() {
  const rand = rng(7);
  const paths: { id: number; d: string; o: number }[] = [];
  for (let i = 0; i < LINES; i++) {
    const base = 40 + i * 17;
    const waves = Array.from({ length: 4 }, () => ({ f: 0.004 + rand() * 0.02, p: rand() * Math.PI * 2, a: 0.3 + rand() * 0.7 }));
    let d = `M0 ${base}`;
    for (let x = 0; x <= W; x += STEP) {
      // Quiet edges, busy middle, like a waveform stack.
      const env = Math.sin((Math.PI * x) / W) ** 2;
      const n = waves.reduce((sum, w) => sum + w.a * Math.sin(x * w.f + w.p), 0) + (rand() - 0.5) * 0.8;
      const y = base - env * (10 + Math.abs(n) * 18);
      d += ` L${x} ${y.toFixed(1)}`;
    }
    paths.push({ id: i, d, o: 0.25 + (i / LINES) * 0.75 });
  }
  return paths;
}

const PATHS = ridgePaths();

function Ridgelines({ className }: { className?: string }) {
  return (
    <svg aria-hidden className={className} viewBox={`0 0 ${W} ${40 + LINES * 17 + 10}`} preserveAspectRatio="none">
      <defs>
        <linearGradient id="auth-ridge" x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="oklch(0.62 0.2 285)" />
          <stop offset="1" stopColor="oklch(0.7 0.2 350)" />
        </linearGradient>
      </defs>
      {PATHS.map(({ id, d, o }) => (
        <path
          key={id}
          d={`${d} L${W} 400 L0 400 Z`}
          fill="var(--background)"
          stroke="url(#auth-ridge)"
          strokeWidth="1.5"
          strokeOpacity={o}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}
