// The Capacitor CLI (and @capacitor/ios) are build tools for the iOS shell only,
// installed on the build Mac, not dependencies of the web app (they pull in a
// tar version with open advisories). So the config is typed locally.
interface CapacitorConfig {
  appId: string;
  appName: string;
  webDir: string;
  server?: { url?: string; cleartext?: boolean; allowNavigation?: string[] };
  ios?: { contentInset?: 'automatic' | 'scrollableAxes' | 'never' | 'always'; limitsNavigationsToAppBoundDomains?: boolean };
}

/**
 * Capacitor config for the AIDJ iOS shell (beta, sideloaded).
 *
 * Strategy: this is NOT a bundled offline app. AIDJ is a TanStack Start SSR
 * app with server API routes, better-auth cookies, a WebSocket sync channel,
 * and audio streamed from Navidrome — all of which already run on the deployed
 * server. So the native shell just points a WKWebView at the live server
 * (`server.url`) and loads the real app unchanged. Zero SSR-bundling work.
 *
 * The ONLY thing we add natively is audio playback (the NativeAudio plugin),
 * because a WKWebView has the same WebKit background-audio limits as Safari —
 * wrapping the web audio pipeline would NOT fix the background/lock-screen
 * failures (issues #165 / #166). Playback moves to AVQueuePlayer +
 * AVAudioSession + MPNowPlayingInfoCenter; the web app sends it commands.
 *
 * Set CAP_SERVER_URL to your own AIDJ server (or a LAN IP for on-device
 * testing against `npm run dev`); mobile/build-ios.sh requires it.
 */
const serverUrl = process.env.CAP_SERVER_URL ?? 'https://aidj.appahouse.com';
const serverHost = new URL(serverUrl).hostname;

const config: CapacitorConfig = {
  appId: 'com.appahouse.aidj',
  appName: 'AIDJ',
  // webDir is required by the CLI even in server.url mode; a throwaway folder
  // with a placeholder index.html satisfies `cap sync` without bundling the app.
  webDir: 'mobile/www',
  server: {
    url: serverUrl,
    cleartext: false,
    // The app's own host (streams and cover art go through it too).
    allowNavigation: [serverHost],
    // Bundled page shown when the server can't load: opens the native offline
    // screen with the songs stored on the phone (mobile/www/offline.html).
    errorPath: 'offline.html',
  },
  ios: {
    // Required entitlement for background audio is added in Xcode
    // (UIBackgroundModes: audio) — see mobile/README.md.
    contentInset: 'always',
    limitsNavigationsToAppBoundDomains: false,
  },
};

export default config;
