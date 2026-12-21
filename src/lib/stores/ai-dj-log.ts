import * as Sentry from '@sentry/tanstackstart-react';

type Attrs = Record<string, string | number | boolean | null | undefined>;

/** "Nothing to do" lines repeat on every queue update: log a repeat at most once a minute. */
const QUIET = new Set(['skipped', 'waiting']);
const REPEAT_MS = 60_000;
let last: { key: string; at: number } | null = null;

/**
 * One line per AI DJ decision (skipped, waiting for the drip, fetching, added,
 * nothing found, failed) to the console and Sentry Logs, so "the AI DJ added
 * nothing" can be told apart from "it added songs that look like mine".
 * Never throws into the store.
 */
export function aiDJLog(level: 'info' | 'warn', message: string, attrs: Attrs = {}): void {
  const data: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) data[k] = v;
  if (QUIET.has(message)) {
    const { remainingSec: _ignored, ...same } = data;
    const key = JSON.stringify([message, same]);
    const now = Date.now();
    if (last && last.key === key && now - last.at < REPEAT_MS) return;
    last = { key, at: now };
  } else {
    last = null;
  }
  const line = `[AI DJ] ${message}`;
  try { (level === 'info' ? console.log : console.warn)(line, data); } catch { /* broken console shim */ }
  try {
    Sentry.addBreadcrumb({ category: 'ai-dj', level: level === 'warn' ? 'warning' : 'info', message, data });
    Sentry.logger?.[level]?.(line, data);
  } catch { /* Sentry not initialised */ }
}

/** Test hook. */
export function resetAIDJLog(): void {
  last = null;
}
