import { createFileRoute } from "@tanstack/react-router";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * GET /api/health — for Docker, Coolify and uptime monitors, and for the
 * iPhone app while it looks for the server (Reconnect.swift). No sign-in.
 * Returns 200 when the database answers within 3 seconds and 503 when it
 * doesn't. It never includes error text, since anyone who can reach the URL
 * can call it. Server-only route (no component), so `db` never reaches the
 * client bundle.
 */
const DB_TIMEOUT_MS = 3000;

async function databaseAnswers(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), DB_TIMEOUT_MS);
  });
  const query = db
    .execute(sql`select 1`)
    .then(() => true as const)
    .catch(() => false as const);
  try {
    return await Promise.race([query, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () => {
        const started = performance.now();
        const ok = await databaseAnswers();
        const latencyMs = Math.round(performance.now() - started);
        return Response.json(
          {
            status: ok ? "ok" : "unavailable",
            timestamp: new Date().toISOString(),
            checks: {
              database: ok ? { status: "ok", latencyMs } : { status: "unavailable" },
            },
          },
          { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
        );
      },
    },
  },
});
