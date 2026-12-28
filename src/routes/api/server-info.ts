import { createFileRoute } from "@tanstack/react-router";
import { buildServerInfo } from "~/lib/server-info";
import { isMusicAssistantConfigured } from "~/lib/services/music-assistant";

/**
 * GET /api/server-info — what the iOS server picker reads before sign-in (#554): the server's name,
 * version, `apiVersion`, sign-in methods, invite-only and demo flags, features and the oldest app
 * version it works with. No sign-in, like /api/health and /api/auth-options, because the app needs it
 * before there's a session. Nothing in it is a secret (see buildServerInfo).
 */
export const Route = createFileRoute("/api/server-info")({
  server: {
    handlers: {
      GET: async () =>
        Response.json(
          buildServerInfo(
            process.env,
            { version: __APP_VERSION__, commit: __APP_COMMIT__ },
            { speakers: isMusicAssistantConfigured() },
          ),
          { headers: { "Cache-Control": "public, max-age=60" } },
        ),
    },
  },
});
