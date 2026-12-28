/**
 * Browser Sentry init (#607). `src/client.tsx` imports this first, before the app.
 * Without VITE_SENTRY_DSN at build time nothing is initialised and no request goes to Sentry.
 *
 * No Session Replay: a recording starts with the page's address as it is, and Sentry has no hook that
 * could take a token out of that part. Errors and traces do go there, scrubbed (`scrubString`).
 */
import * as Sentry from "@sentry/tanstackstart-react";
import { clientEnv } from "@/env/client";
import { clientSentryOptions, initSentry } from "@/lib/sentry/config";

initSentry(Sentry.init, clientSentryOptions({ dsn: clientEnv.VITE_SENTRY_DSN, mode: import.meta.env.MODE }));
