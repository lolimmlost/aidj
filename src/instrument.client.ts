/**
 * Browser Sentry init (#607). `src/client.tsx` imports this first, before the app.
 * Without VITE_SENTRY_DSN at build time nothing is initialised and no request goes to Sentry.
 *
 * No Session Replay: a recording opens with the page address as it is, and Sentry gives no hook to
 * scrub that part, so an email or token in a URL would reach it. Errors and traces still go, scrubbed.
 */
import * as Sentry from "@sentry/tanstackstart-react";
import { clientEnv } from "@/env/client";
import { clientSentryOptions, initSentry } from "@/lib/sentry/config";

initSentry(Sentry.init, clientSentryOptions({ dsn: clientEnv.VITE_SENTRY_DSN, mode: import.meta.env.MODE }));
