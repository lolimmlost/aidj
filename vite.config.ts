import { readFileSync } from "node:fs";
import { sentryTanstackStart } from "@sentry/tanstackstart-react/vite";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { viteWebSocketPlugin } from "./vite-ws-plugin";

/**
 * Suppress Vite's unconditional full-page reload when the HMR WebSocket
 * reconnects after a network disruption.  Without this, switching networks
 * (WiFi → cellular, VPN toggle, etc.) kills the running audio session.
 *
 * Vite fires `vite:beforeFullReload` with `{ path: '*' }` on reconnect.
 * Real file changes carry the actual file path.  We cancel the wildcard
 * reload and let Vite continue with its normal HMR channel instead.
 *
 * @see https://github.com/vitejs/vite/issues/5675
 */
function hmrNoReloadOnReconnect(): Plugin {
  return {
    name: 'hmr-no-reload-on-reconnect',
    enforce: 'post',
    transformIndexHtml(html) {
      // Only inject in development
      if (process.env.NODE_ENV === 'production') return html;

      return html.replace(
        '</body>',
        `<script>
  if (import.meta.hot) {
    // Track whether the HMR WS just reconnected (vs first connect)
    let wasDisconnected = false;
    window.addEventListener('vite:ws:disconnect', () => { wasDisconnected = true; });
    window.addEventListener('vite:ws:connect', () => {
      if (wasDisconnected) {
        // Mark a short window where we suppress the reconnect reload
        window.__viteReconnecting = true;
        setTimeout(() => { window.__viteReconnecting = false; }, 2000);
      }
    });
    window.addEventListener('vite:beforeFullReload', (e) => {
      if (window.__viteReconnecting) {
        console.log('[HMR] Suppressed full reload on network reconnect');
        e.preventDefault();
      }
    });
  }
</script></body>`
      );
    },
  };
}

// Shown in Settings and the desktop sidebar (#433). Coolify sets SOURCE_COMMIT and
// GitHub Actions sets GITHUB_SHA; anything else is a local build.
const appVersion: string = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")).version;
const appCommit = process.env.SOURCE_COMMIT || process.env.GITHUB_SHA || "dev";

// Sentry release (#607): the deployed commit when Coolify sets SOURCE_COMMIT, else none.
const sentryRelease = process.env.SOURCE_COMMIT?.trim() || undefined;

export default defineConfig({
  optimizeDeps: {
    include: ['use-sync-external-store'],
  },
  resolve: {
    alias: {
      // better-auth ships ESM that does `import { ms } from "ms"` but the ms
      // package only has a default export.  This shim re-exports it as named.
      ms: new URL('ms-shim.mjs', import.meta.url).pathname,
    },
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'development'),
    __APP_VERSION__: JSON.stringify(appVersion),
    __APP_COMMIT__: JSON.stringify(appCommit),
  },
  server: {
    host: '0.0.0.0',  // Allow access from any IP on the local network
    port: 3003,
    allowedHosts: ['dev3.appahouse.com', 'localhost'],
    cors: {
      origin: true,  // Allow all origins in development
      credentials: true,
    },
  },
  // Build settings shared by client + server
  build: {
    chunkSizeWarningLimit: 500,
    // Production leaves this unset so Sentry's plugin decides (#607): with SENTRY_AUTH_TOKEN it
    // builds hidden source maps, uploads them and deletes them from the output, so none are
    // served; without the token there are none, as before.
    sourcemap: process.env.NODE_ENV !== 'production' ? true : undefined,
    minify: 'esbuild',
  },
  // Client-only build optimization (manualChunks must NOT apply to the server
  // build or it splits the server entry into chunks and breaks `vite preview`)
  environments: {
    client: {
      build: {
        rollupOptions: {
          output: {
            manualChunks(id: string) {
              if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
                return 'vendor-react';
              }
              if (id.includes('node_modules/@tanstack/react-query') || id.includes('node_modules/@tanstack/react-router')) {
                return 'vendor-tanstack';
              }
              if (id.includes('node_modules/zustand')) {
                return 'vendor-zustand';
              }
              if (id.includes('node_modules/@radix-ui')) {
                return 'vendor-radix';
              }
              if (id.includes('node_modules/lucide-react')) {
                return 'vendor-icons';
              }
              if (id.includes('/components/dashboard/DJFeatures') || id.includes('/components/dashboard/MoreFeatures')) {
                return 'dashboard-features';
              }
              if (id.includes('/components/dj/mix-compatibility-badges')) {
                return 'dj-components';
              }
              if (id.includes('/components/discovery/DiscoveryQueuePanel')) {
                return 'discovery-components';
              }
            },
            chunkFileNames: 'assets/[name]-[hash].js',
            entryFileNames: 'assets/[name]-[hash].js',
            assetFileNames: 'assets/[name]-[hash].[ext]',
          },
        },
      },
    },
  },
  plugins: [
    devtools(),
    tsConfigPaths({
      projects: ["./tsconfig.json"],
    }),
    // Prevent Vite from doing a full page reload when HMR WS reconnects after network change
    hmrNoReloadOnReconnect(),
    // WebSocket support for playback sync (Spotify Connect-style)
    viteWebSocketPlugin(),
    tanstackStart({
      // https://github.com/TanStack/router/discussions/2863#discussioncomment-13713677
      customViteReactPlugin: true,

      tsr: {
        quoteStyle: "double",
        semicolons: true,
      },

      // https://tanstack.com/start/latest/docs/framework/react/hosting#deployment
      // Use "cloudflare-pages" for Cloudflare deployment, "node-server" for Node.js
      target: process.env.DEPLOY_TARGET === "cloudflare" ? "cloudflare-pages" : "node-server",
    }),
    viteReact({
      // https://react.dev/learn/react-compiler
      babel: {
        plugins: [
          [
            "babel-plugin-react-compiler",
            {
              target: "19",
            },
          ],
        ],
      },
    }),
    tailwindcss(),
    // Must stay last, after tanstackStart() (#607). Source maps upload only when
    // SENTRY_AUTH_TOKEN is set at build time; without it the build skips the upload.
    sentryTanstackStart({
      org: process.env.SENTRY_ORG || "appahouse",
      project: process.env.SENTRY_PROJECT || "aidj",
      authToken: process.env.SENTRY_AUTH_TOKEN,
      // The plugin's own usage reports to Sentry: off, so a build makes no Sentry call without the token.
      telemetry: false,
      release: sentryRelease
        ? // The Docker build has no .git, so Sentry can't read the commits itself.
          { name: sentryRelease, setCommits: false }
        : // No SOURCE_COMMIT: no release, rather than one guessed from git.
          { inject: false, create: false },
      // An upload problem must never fail a deploy.
      errorHandler: (err) => {
        console.warn(`[Sentry] Source map upload failed, continuing the build: ${err.message}`);
      },
    }),
  ],
});
