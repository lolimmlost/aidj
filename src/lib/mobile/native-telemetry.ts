import * as Sentry from '@sentry/tanstackstart-react';

/**
 * Telemetry for the iOS native playback engine.
 *
 * Every native event goes to the console (Eruda, /api/debug/logs) and to
 * Sentry Logs, so a phone session can be followed remotely without the debug
 * build. Real problems also become Sentry issues, at most
 * MAX_ISSUES_PER_KIND per kind per page load so a retry loop can't flood the
 * quota. Telemetry never throws into playback code.
 */

export type NativeLogLevel = 'info' | 'warn' | 'error';
type Attrs = Record<string, string | number | boolean | null | undefined>;

export const MAX_ISSUES_PER_KIND = 3;

/** Plugin diagnostic messages that mean something went wrong (vs. routine notes). */
const PROBLEM_DIAGNOSTIC = /failed|budget spent|non-transient|nothing loaded/i;

const issueCounts = new Map<string, number>();

/** Groups messages that differ only in numbers, ids or positions. */
export function problemKind(message: string): string {
  return message
    .replace(/\b(?=[0-9a-z]*\d)[0-9a-z]{16,}\b/gi, '<id>')
    .replace(/-?\d+(\.\d+)?/g, '#')
    .slice(0, 120);
}

export function isProblemDiagnostic(message: string): boolean {
  return PROBLEM_DIAGNOSTIC.test(message);
}

function clean(attrs: Attrs = {}): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = { audio_engine: 'native' };
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

export function nativeLog(level: NativeLogLevel, message: string, attrs?: Attrs): void {
  const data = clean(attrs);
  const line = `[NATIVE] ${message}`;
  try {
    (level === 'info' ? console.log : level === 'warn' ? console.warn : console.error)(line, data);
  } catch { /* console replaced by a broken shim */ }
  try {
    Sentry.addBreadcrumb({ category: 'native-audio', level: level === 'warn' ? 'warning' : level, message, data });
    Sentry.logger?.[level]?.(line, data);
  } catch { /* Sentry not initialised or failing: never affect playback */ }
}

/** Logs a problem and reports it as a Sentry issue (rate-limited per kind). */
export function nativeProblem(message: string, attrs?: Attrs, error?: unknown): void {
  const detail = error instanceof Error ? error.message : error != null ? String(error) : undefined;
  nativeLog('warn', message, { ...attrs, error: detail });
  const kind = problemKind(message);
  const n = (issueCounts.get(kind) ?? 0) + 1;
  issueCounts.set(kind, n);
  if (n > MAX_ISSUES_PER_KIND) return;
  try {
    Sentry.captureMessage(`[NATIVE] ${kind}`, {
      level: 'warning',
      tags: { audio_engine: 'native' },
      fingerprint: ['native-audio', kind],
      extra: { ...clean(attrs), message, error: detail },
    });
  } catch { /* see nativeLog */ }
}

/** Marks every later Sentry event from this page as coming from the native engine. */
export function tagNativeSession(): void {
  try { Sentry.setTag('audio_engine', 'native'); } catch { /* see nativeLog */ }
}

/** Test hook. */
export function resetNativeTelemetry(): void {
  issueCounts.clear();
}
