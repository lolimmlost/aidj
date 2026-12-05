import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Heart, Radio, Sparkles, UserRound, X } from 'lucide-react';
import { GlassSheet } from '@/components/glass/GlassSheet';
import { useOnboardingStatus } from '@/lib/hooks/useOnboardingStatus';
import { DATA_MATURITY } from '@/lib/constants/onboarding';
import { cn } from '@/lib/utils';
import { ArtistPicker } from './ArtistPicker';
import { SyncLikedSongs } from './SyncLikedSongs';
import { LastfmImport } from './LastfmImport';
import { OnboardingGlassContext } from './StepFrame';
import { STEP_LABELS, TOTAL_STEPS, useOnboardingWizard } from './OnboardingWizard';

/** Same key as the classic ProfileNudge, so dismissing it on one design hides it on both. */
const DISMISS_KEY = 'aidj-profile-nudge-dismissed';

const STEPS = [
  { icon: UserRound, title: 'Pick a few artists', sub: 'Three or more you love' },
  { icon: Heart, title: 'Sync your liked songs', sub: 'Stars from your library' },
  { icon: Radio, title: 'Connect Last.fm', sub: 'Optional: bring your history' },
];

/**
 * The shadcn buttons and inputs inside the steps, restyled for the sheet: pill buttons and
 * 44 px fields, 16 px text so iOS doesn't zoom. Scoped by data-slot so the classic card is untouched.
 */
const GLASS_CONTROLS = cn(
  '[&_[data-slot=button]]:h-11 [&_[data-slot=button]]:rounded-full [&_[data-slot=button]]:px-5 [&_[data-slot=button]]:text-[15px] [&_[data-slot=button]]:font-semibold',
  '[&_[data-slot=input]]:h-11 [&_[data-slot=input]]:rounded-xl [&_[data-slot=input]]:border-foreground/10 [&_[data-slot=input]]:bg-foreground/5 [&_[data-slot=input]]:text-[16px]',
  '[&_h2]:font-display [&_h2]:text-[20px] [&_h2]:font-bold [&_h2]:tracking-[-0.01em]',
);

/**
 * Glass design: onboarding on Home. A brand-new account (no plays, never finished or skipped
 * setup) gets a welcome card; someone who skipped gets a small "finish setting up" row they can
 * dismiss. Either opens the same three-step wizard as the classic dashboard, in a sheet.
 * Renders nothing until the status has loaded, and nothing if it failed, so an existing account
 * never sees the welcome by mistake.
 */
export function GlassOnboarding({ className }: { className?: string }) {
  const { onboardingCompleted, onboardingSkipped, dataMaturity, isLoading } = useOnboardingStatus();
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const queryClient = useQueryClient();

  if (isLoading || !dataMaturity || onboardingCompleted) return null;

  const isNew = !onboardingSkipped && dataMaturity.listeningHistoryCount < DATA_MATURITY.EMERGING;
  const showNudge = onboardingSkipped && !dismissed;

  const skip = async () => {
    try {
      await fetch('/api/onboarding/skip', { method: 'POST', credentials: 'include' });
      queryClient.invalidateQueries({ queryKey: ['onboarding-status'] });
    } catch (err) {
      console.error('Failed to skip onboarding:', err);
    }
  };
  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, 'true');
    } catch {
      // localStorage unavailable
    }
  };

  // Like the classic wizard, every opening starts at artists (steps already done are quick to pass)
  const sheet = <GlassOnboardingSheet open={open} onOpenChange={setOpen} />;

  if (isNew) {
    return (
      <>
        <section aria-labelledby="glass-welcome" className={cn('glass-surface relative overflow-hidden rounded-[20px] p-4', className)}>
          <div
            aria-hidden
            className="pointer-events-none absolute -right-16 -top-20 size-56 rounded-full bg-[radial-gradient(circle,color-mix(in_oklch,var(--primary)_45%,transparent),transparent_70%)]"
          />
          <p className="relative font-mono text-[10px] tracking-[0.14em] text-primary">WELCOME TO AIDJ</p>
          <h2 id="glass-welcome" className="relative mt-1 font-display text-[22px] font-extrabold leading-7 tracking-[-0.02em]">
            Teach AIDJ your taste
          </h2>
          <p className="relative mt-1 text-[13px] text-muted-foreground">
            Three quick steps, about two minutes. Radio, mixes and picks get better from the first song.
          </p>
          <ol className="relative mt-3 flex flex-col gap-1">
            {STEPS.map((s, i) => (
              <li key={s.title} className="flex items-center gap-3 py-1">
                <span className="glass-flat grid size-9 shrink-0 place-items-center rounded-xl text-primary">
                  <s.icon className="size-[18px]" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-semibold">
                    <span className="sr-only">Step {i + 1}: </span>
                    {s.title}
                  </span>
                  <span className="block truncate text-[13px] text-muted-foreground">{s.sub}</span>
                </span>
              </li>
            ))}
          </ol>
          <div className="relative mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="group flex h-11 flex-1 items-center justify-center gap-2 rounded-full bg-primary text-[15px] font-semibold text-primary-foreground shadow-[0_14px_34px_-14px_color-mix(in_oklch,var(--primary)_80%,transparent)] transition-transform duration-[120ms] [-webkit-tap-highlight-color:transparent] active:scale-[0.97]"
            >
              Get started
              <ArrowRight className="size-4 transition-transform duration-200 group-hover:translate-x-1" aria-hidden />
            </button>
            <button
              type="button"
              onClick={skip}
              className="h-11 rounded-full px-4 text-[15px] font-semibold text-muted-foreground [-webkit-tap-highlight-color:transparent] active:bg-foreground/5"
            >
              Not now
            </button>
          </div>
        </section>
        {sheet}
      </>
    );
  }

  if (showNudge) {
    return (
      <>
        <div className={cn('glass-surface flex items-center gap-3 rounded-[18px] py-2 pl-3 pr-1.5', className)}>
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary/15 text-primary">
            <Sparkles className="size-[18px]" aria-hidden />
          </span>
          <button type="button" onClick={() => setOpen(true)} className="min-w-0 flex-1 text-left [-webkit-tap-highlight-color:transparent]">
            <span className="block truncate text-[15px] font-semibold">Finish setting up</span>
            <span className="block truncate text-[13px] text-muted-foreground">Tell AIDJ your taste for better picks</span>
          </button>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="h-9 shrink-0 rounded-full px-3 text-[13px] font-semibold text-primary [-webkit-tap-highlight-color:transparent]"
          >
            Set up
          </button>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Dismiss"
            className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground [-webkit-tap-highlight-color:transparent]"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        {sheet}
      </>
    );
  }

  return null;
}

/** The three-step wizard in a tall glass sheet, with a segmented progress bar under the title. */
export function GlassOnboardingSheet({ open, onOpenChange, initialStep = 1 }: { open: boolean; onOpenChange: (open: boolean) => void; initialStep?: number }) {
  return (
    <GlassSheet
      open={open}
      onOpenChange={onOpenChange}
      tall
      title="Set up AIDJ"
      description="Pick artists, sync liked songs and connect Last.fm"
      header={null}
    >
      {/* Mounted only while open, so each opening starts fresh */}
      {open && <WizardBody initialStep={initialStep} onClose={() => onOpenChange(false)} />}
    </GlassSheet>
  );
}

function WizardBody({ initialStep, onClose }: { initialStep: number; onClose: () => void }) {
  const { currentStep, handleSkipAll, handleStepComplete, handleFinish } = useOnboardingWizard(initialStep, onClose);
  return (
    <OnboardingGlassContext.Provider value>
      <div className="pb-1">
        <div className="flex items-center justify-between">
          <p className="text-[13px] text-muted-foreground">
            Step {currentStep} of {TOTAL_STEPS}
          </p>
          <button
            type="button"
            onClick={handleSkipAll}
            className="h-9 rounded-full px-3 text-[13px] font-semibold text-muted-foreground [-webkit-tap-highlight-color:transparent] active:bg-foreground/5"
          >
            Skip setup
          </button>
        </div>
        <div className="mt-1 flex gap-1.5" aria-hidden>
          {STEP_LABELS.map((label, i) => (
            <span
              key={label}
              className={cn(
                'h-1 flex-1 rounded-full transition-colors duration-300',
                i + 1 <= currentStep ? 'bg-primary' : 'bg-foreground/15',
              )}
            />
          ))}
        </div>
      </div>
      <div className={cn('mt-3', GLASS_CONTROLS)}>
        {currentStep === 1 && <ArtistPicker onComplete={handleStepComplete} />}
        {currentStep === 2 && <SyncLikedSongs onComplete={handleStepComplete} />}
        {currentStep === 3 && <LastfmImport onComplete={handleFinish} />}
      </div>
    </OnboardingGlassContext.Provider>
  );
}
