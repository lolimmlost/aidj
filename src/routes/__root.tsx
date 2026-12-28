/// <reference types="vite/client" />
import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  Scripts,
  ScriptOnce,
  useRouterState,
} from "@tanstack/react-router";

import { authQueryOptions, type AuthQueryResult } from "~/lib/auth/queries";
import appCss from "~/styles.css?url";

import { ThemeProvider } from "~/components/theme-provider";
import { Toaster } from "~/components/ui/sonner";
import { PlayerBar } from "~/components/layout/PlayerBar";
import { QueuePanel } from "~/components/ui/queue-panel";
import { MobileNav } from "~/components/ui/mobile-nav";
import { AppLayout } from "~/components/layout";
import { useAudioStore } from "~/lib/stores/audio";
import { useServiceWorker } from "~/lib/hooks/useServiceWorker";
import { useEruda } from "~/lib/hooks/useEruda";
import { useDocumentTitle } from "~/lib/hooks/useDocumentTitle";
import { usePageLog } from "~/lib/hooks/usePageLog";
import { useNavTiming } from "~/lib/hooks/useNavTiming";
import { BOOT_SCRIPT } from "~/lib/utils/boot-watchdog";
import { KeyboardShortcutsDialog } from "~/components/keyboard-shortcuts-dialog";

// Default link-preview image (#361). Absolute: unfurlers (iMessage, Discord, Slack) skip relative og:image URLs.
const OG_IMAGE = `${(import.meta.env.VITE_BASE_URL ?? "").replace(/\/+$/, "")}/og-image.png`;
// Default link-preview words, from the 1.6 launch kit. Song, album and artist links set their own (#361).
const SITE_DESCRIPTION =
  "AIDJ is a self-hosted music app with an AI DJ: beat-matched crossfades, a turntable player and a glass design for phone, iPad and desktop. Works with Navidrome.";
const SHARE_TITLE = "AIDJ 1.6: The glass update";
const SHARE_DESCRIPTION = "Your own music, mixed like a DJ.";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
  user: AuthQueryResult;
}>()({
  beforeLoad: async ({ context }) => {
    // we're using react-query for client-side caching to reduce client-to-server calls, see /src/router.tsx
    // better-auth's cookieCache is also enabled server-side to reduce server-to-db calls, see /src/lib/auth/auth.ts
    const user = await context.queryClient.ensureQueryData({
      ...authQueryOptions(),
      revalidateIfStale: false,
    });
    return { user };
  },
  head: () => ({
    meta: [
      {
        charSet: "utf-8",
      },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, viewport-fit=cover, maximum-scale=1, user-scalable=no",
      },
      {
        title: "AIDJ · Your music, mixed by an AI DJ",
      },
      {
        name: "description",
        content: SITE_DESCRIPTION,
      },
      {
        name: "keywords",
        content: "AI DJ, AI DJ app, auto DJ, DJ mix app, beat matching, crossfade music player, self-hosted music, Navidrome client, Subsonic player",
      },
      {
        name: "author",
        content: "AIDJ",
      },
      {
        name: "robots",
        content: "noindex",
      },
      // PWA - iOS specific
      {
        name: "apple-mobile-web-app-capable",
        content: "yes",
      },
      {
        name: "apple-mobile-web-app-status-bar-style",
        content: "black-translucent",
      },
      {
        name: "apple-mobile-web-app-title",
        content: "AIDJ",
      },
      // PWA - Android/Chrome
      {
        name: "mobile-web-app-capable",
        content: "yes",
      },
      {
        name: "theme-color",
        content: "#8b5cf6",
      },
      {
        name: "msapplication-TileColor",
        content: "#8b5cf6",
      },
      // Open Graph
      {
        property: "og:title",
        content: SHARE_TITLE,
      },
      {
        property: "og:description",
        content: SHARE_DESCRIPTION,
      },
      {
        property: "og:type",
        content: "website",
      },
      { property: "og:site_name", content: "AIDJ" },
      { property: "og:image", content: OG_IMAGE },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: "AIDJ — your library, mixed" },
      {
        name: "twitter:card",
        content: "summary_large_image",
      },
      {
        name: "twitter:title",
        content: SHARE_TITLE,
      },
      {
        name: "twitter:description",
        content: SHARE_DESCRIPTION,
      },
      { name: "twitter:image", content: OG_IMAGE },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      // PWA Manifest
      { rel: "manifest", href: "/manifest.json" },
      // iOS icons
      { rel: "apple-touch-icon", href: "/icons/icon-152x152.png" },
      { rel: "apple-touch-icon", sizes: "180x180", href: "/icons/icon-192x192.png" },
      // iOS splash screens (generated for common device sizes)
      { rel: "apple-touch-startup-image", href: "/icons/icon-512x512.png" },
      // Favicon
      { rel: "icon", type: "image/png", sizes: "32x32", href: "/icons/icon-32x32.png" },
      { rel: "icon", type: "image/png", sizes: "16x16", href: "/icons/icon-16x16.png" },
    ],
  }),
  component: RootComponent,
});

function RootComponent() {
  // narrow selectors: the root re-rendering on every playback tick re-rendered the whole page under it
  const hasActiveSong = useAudioStore((s) => s.playlist.length > 0 && s.currentSongIndex >= 0);
  const isPlaying = useAudioStore((s) => s.isPlaying);
  const routerState = useRouterState();
  const currentPath = routerState.location.pathname;

  // Register service worker for PWA functionality
  useServiceWorker();

  // Load Eruda debug console if ?debug=true in URL
  useEruda();

  // Per-route tab title, or the playing track (#287)
  useDocumentTitle();

  // How this page started, what it goes through, and other copies of the app open next to it (#446)
  usePageLog();

  // Where each page change spends its time (`nav` lines in the page log)
  useNavTiming();

  // Use new AppLayout for main app routes (dashboard, library, playlists, dj, settings, music-identity)
  const useNewLayout = currentPath.startsWith('/dashboard') ||
                       currentPath.startsWith('/library') ||
                       currentPath.startsWith('/playlists') ||
                       currentPath.startsWith('/dj') ||
                       currentPath.startsWith('/downloads') ||
                       currentPath.startsWith('/settings') ||
                       currentPath.startsWith('/music-identity') ||
                       currentPath.startsWith('/admin') ||
                       currentPath.startsWith('/tasks');

  // Routes that should NOT have the new layout (landing, auth pages)
  // /debug/* is a bare test bench: no nav and no PlayerBar, so the web
  // player's <audio> decks / AudioContext never mount there.
  const isAuthPage = currentPath.startsWith('/login') ||
                     currentPath.startsWith('/signup') ||
                     currentPath.startsWith('/debug') ||
                     currentPath === '/';

  return (
    <RootDocument>
      {useNewLayout ? (
        // New three-column layout for main app (includes MobileNav internally)
        <AppLayout>
          <Outlet />
        </AppLayout>
      ) : (
        // Legacy layout for landing/auth pages
        <>
          {!isAuthPage && <MobileNav />}
          <div className={`transition-all duration-300 ${hasActiveSong && !isAuthPage ? 'pb-24 md:pb-20' : ''}`}>
            <Outlet />
          </div>
          {/* CRITICAL: Always render PlayerBar to preserve audio elements across state changes.
             Unmounting destroys <audio> elements and kills playback. Hide visually instead. */}
          {!isAuthPage && (
            <>
              <div className={`transition-all duration-300 fixed bottom-0 left-0 right-0 z-50 ${!hasActiveSong ? 'hidden' : isPlaying ? 'bg-background border-t' : 'opacity-50'}`}>
                <PlayerBar />
              </div>
              {hasActiveSong && <QueuePanel />}
            </>
          )}
        </>
      )}
    </RootDocument>
  );
}

function RootDocument({ children }: { readonly children: React.ReactNode }) {
  return (
    // suppress since we're updating the "dark" class in ThemeProvider
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Reports a page whose app never starts (#446). React hoists the stylesheet above it: see boot-watchdog.ts for what it misses */}
        <ScriptOnce>{BOOT_SCRIPT}</ScriptOnce>
        <HeadContent />
      </head>
      <body>
        <ThemeProvider>
          {children}
          <Toaster richColors />
          {/* "?" and the Settings row open it (#285). Mounted here, not in PlayerBar,
             which renders nothing until a song is queued. */}
          <KeyboardShortcutsDialog />
        </ThemeProvider>

        <Scripts />
      </body>
    </html>
  );
}
