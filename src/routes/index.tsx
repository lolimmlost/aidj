import { createFileRoute, redirect } from '@tanstack/react-router';
import { ThemeToggle } from '~/components/theme-toggle';
import HeroSection from '~/components/landing/HeroSection';
import FeaturesSection from '~/components/landing/FeaturesSection';
import MoodSection from '~/components/landing/MoodSection';
import IntegrationsSection from '~/components/landing/IntegrationsSection';
import TechStackSection from '~/components/landing/TechStackSection';
import CTASection from '~/components/landing/CTASection';
import { isDemoMode } from '~/lib/demo/demo-mode';

export const Route = createFileRoute('/')({
  component: Home,
  beforeLoad: async ({ context }) => {
    // If user is logged in, redirect to dashboard
    if (context.user) {
      throw redirect({ to: '/dashboard' });
    }
    // the public demo opens straight on the one-tap sign-in
    if (isDemoMode()) {
      throw redirect({ to: '/login' });
    }
  },
  head: () => ({ meta: [{ name: "robots", content: "index, follow" }] }),
});

/** Glass design: the brand glow (as on the sign-in pages) behind frosted sections. */
function LandingGlow() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      <div className="absolute -left-24 -top-32 size-[420px] rounded-full bg-[oklch(0.55_0.24_285)] opacity-45 blur-[90px] dark:opacity-50 md:size-[620px]" />
      <div className="absolute -right-32 top-[18svh] size-[360px] rounded-full bg-[oklch(0.7_0.13_200)] opacity-30 blur-[90px] dark:opacity-25 md:size-[520px]" />
      <div className="absolute left-1/3 top-[85svh] size-[380px] rounded-full bg-[oklch(0.65_0.22_340)] opacity-20 blur-[100px]" />
      <div className="absolute -left-20 top-[45%] size-[420px] rounded-full bg-[oklch(0.55_0.24_285)] opacity-25 blur-[110px] dark:opacity-30" />
      <div className="absolute -right-24 top-[70%] size-[380px] rounded-full bg-[oklch(0.7_0.13_200)] opacity-25 blur-[110px] dark:opacity-20" />
      <div className="absolute bottom-0 left-1/4 size-[460px] rounded-full bg-[oklch(0.65_0.22_340)] opacity-20 blur-[120px]" />
    </div>
  );
}

function Home() {
  return (
    <div className="glass-page glass-home relative min-h-svh overflow-hidden bg-background text-foreground">
      <LandingGlow />
      <div className="fixed right-[max(1rem,env(safe-area-inset-right))] top-[calc(env(safe-area-inset-top)+1rem)] z-50 rounded-full [&_button]:rounded-full [&_button]:border-[color-mix(in_oklch,var(--foreground)_12%,transparent)] [&_button]:bg-[color-mix(in_oklch,var(--background)_55%,transparent)] [&_button]:backdrop-blur-xl">
        <ThemeToggle />
      </div>
      <div className="relative">
        <HeroSection />
        <FeaturesSection />
        <MoodSection />
        <IntegrationsSection />
        <TechStackSection />
        <CTASection />
      </div>
    </div>
  );
}
