/**
 * TanStack Start instance with Sentry's global middleware (#607).
 *
 * A custom start file turns off Start's default CSRF check on server functions, so it is added
 * back here with the same filter. The middlewares are in variables because Sentry's Vite plugin
 * can't instrument arrays that contain function calls.
 */
import { sentryGlobalFunctionMiddleware, sentryGlobalRequestMiddleware } from "@sentry/tanstackstart-react";
import { createCsrfMiddleware, createStart } from "@tanstack/react-start";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [sentryGlobalRequestMiddleware, csrfMiddleware],
  functionMiddleware: [sentryGlobalFunctionMiddleware],
}));
