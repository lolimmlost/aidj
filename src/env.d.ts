/**
 * Build-time constants that `vite.config.ts` `define` replaces in the bundle.
 * In vitest (which doesn't use that config) they are not defined: read them through
 * `getAppBuildInfo()` in `src/components/app-footer-links.tsx`, which falls back safely,
 * and stub them with `vi.stubGlobal` in tests that need them.
 */
declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;
