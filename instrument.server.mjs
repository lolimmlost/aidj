/**
 * Server Sentry init (#607). It must run before the app, so production loads it with
 * `tsx --import ./instrument.server.mjs server.ts` (Dockerfile CMD and `npm start`), and
 * `server.ts` imports it first as a fallback. Without SENTRY_DSN nothing is initialised and
 * no request goes to Sentry.
 *
 * Local check with the dev server:
 *   NODE_OPTIONS='--import ./instrument.server.mjs' npm run dev
 *
 * The `.ts` imports load through tsx's loader (or Node's own type stripping).
 */
import * as Sentry from "@sentry/tanstackstart-react";
import { env } from "./src/env/server.ts";
import { initSentry, serverSentryOptions } from "./src/lib/sentry/config.ts";

initSentry(
  Sentry.init,
  serverSentryOptions({
    dsn: env.SENTRY_DSN,
    mode: process.env.NODE_ENV,
    release: env.SOURCE_COMMIT,
  }),
);
