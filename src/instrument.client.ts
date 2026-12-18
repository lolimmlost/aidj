/**
 * Browser Sentry init (#607). `src/client.tsx` imports this first, before the app.
 * Without VITE_SENTRY_DSN at build time nothing is initialised and no request goes to Sentry.
 */
import * as Sentry from "@sentry/tanstackstart-react";
import { clientEnv } from "@/env/client";
import { clientSentryOptions, initSentry } from "@/lib/sentry/config";

initSentry(
  (options) =>
    Sentry.init({
      ...options,
      // Replay with its default masking: all text and inputs masked, media blocked.
      integrations: [Sentry.replayIntegration()],
    }),
  clientSentryOptions({ dsn: clientEnv.VITE_SENTRY_DSN, mode: import.meta.env.MODE }),
);
