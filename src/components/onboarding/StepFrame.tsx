import { createContext, use, type ReactNode } from 'react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/** True inside the glass onboarding sheet: steps drop their card (the sheet is the surface). */
export const OnboardingGlassContext = createContext(false);

/** A wizard step's outer box: a Card on the classic dashboard, a plain block in the glass sheet. */
export function StepFrame({ className, children }: { className?: string; children: ReactNode }) {
  const glass = use(OnboardingGlassContext);
  if (glass) return <div className={cn(className, 'pt-1')}>{children}</div>;
  return <Card className={cn(className, 'p-6')}>{children}</Card>;
}
