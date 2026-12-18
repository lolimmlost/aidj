import * as Sentry from "@sentry/tanstackstart-react";
import { QueryClient } from "@tanstack/react-query";
import { createRouter as createTanStackRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";

import { DefaultCatchBoundary } from "@/components/default-catch-boundary";
import { DefaultNotFound } from "@/components/default-not-found";
import { routeTree } from "./routeTree.gen";
import { defaultQueryOptions } from "@/lib/query";
import { supportsViewTransitionTypes, transitionsOptedIn } from "@/lib/utils/view-transition";

export function getRouter() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        ...defaultQueryOptions,
        // Structural sharing helps prevent unnecessary re-renders
        structuralSharing: true,
      },
    },
  });

  const router = createTanStackRouter({
    routeTree,
    context: { queryClient, user: null },
    defaultPreload: "intent",
    // react-query will handle data fetching & caching
    // https://tanstack.com/router/latest/docs/framework/react/guide/data-loading#passing-all-loader-events-to-an-external-cache
    defaultPreloadStaleTime: 0,
    defaultErrorComponent: DefaultCatchBoundary,
    defaultNotFoundComponent: DefaultNotFound,
    scrollRestoration: true,
    // Pages scroll inside <main>'s ScrollArea, not the window: without this a new
    // page opened at the previous page's scroll position. Back/forward still
    // restore it (the viewport carries data-scroll-restoration-id="app-main").
    scrollToTopSelectors: ['window', '[data-scroll-restoration-id="app-main"]'],
    defaultStructuralSharing: true,
    // Page transitions (#289) are OFF by default. On an iPhone (2026-12-05 nav log) opening an
    // album or playlist from glass Home took 2-2.3 s to its first frame while the page itself
    // rendered in 40-80 ms: the transition snapshots both screens, and WebKit is slow to snapshot
    // the many backdrop-filter glass layers on Home. A 220 ms fade isn't worth that.
    // `localStorage['aidj-page-transitions'] = 'on'` brings them back (to compare in the nav log).
    defaultViewTransition: supportsViewTransitionTypes() && transitionsOptedIn()
      ? { types: ({ pathChanged }) => (pathChanged ? ["page"] : false) }
      : false,
  });

  setupRouterSsrQueryIntegration({
    router,
    queryClient,
    handleRedirects: true,
    wrapQueryClient: true,
  });

  // Page-load and navigation spans named after the route (#607). Only in the browser, and only
  // when `src/instrument.client.ts` initialised Sentry (VITE_SENTRY_DSN was set at build time).
  if (!router.isServer && Sentry.getClient()) {
    Sentry.addIntegration(Sentry.tanstackRouterBrowserTracingIntegration(router));
  }

  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
