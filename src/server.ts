/**
 * TanStack Start server entry: the default handler, wrapped for Sentry tracing (#607).
 */
import { getClient, wrapFetchWithSentry } from "@sentry/tanstackstart-react";
import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import type { ServerEntry } from "@tanstack/react-start/server-entry";

const sentryEntry: ServerEntry = wrapFetchWithSentry({
  fetch(request, opts) {
    return handler.fetch(request, opts);
  },
});

export default createServerEntry({
  fetch(request, opts) {
    // Without SENTRY_DSN there is no Sentry client: skip the wrapper, which re-streams every HTML
    // page to add trace tags, so requests are handled exactly as before.
    return getClient() ? sentryEntry.fetch(request, opts) : handler.fetch(request, opts);
  },
});
