/**
 * Browser Sentry init (#607). `src/client.tsx` imports this first, before the app.
 * Without VITE_SENTRY_DSN at build time nothing is initialised and no request goes to Sentry.
 */
import * as Sentry from "@sentry/tanstackstart-react";
import { clientEnv } from "@/env/client";
import { clientSentryOptions, initSentry, scrubRecordingEvent, scrubReplayEvent } from "@/lib/sentry/config";

const client = initSentry(
  (options) =>
    Sentry.init({
      ...options,
      // Replay with its default masking: all text and inputs masked, media blocked. Its URLs are
      // scrubbed like everything else.
      integrations: [Sentry.replayIntegration({ beforeAddRecordingEvent: scrubRecordingEvent })],
    }),
  clientSentryOptions({ dsn: clientEnv.VITE_SENTRY_DSN, mode: import.meta.env.MODE }),
);

// Replay events skip beforeSend; this scrubs the page URLs they carry.
if (client) Sentry.getGlobalScope().addEventProcessor(scrubReplayEvent);
