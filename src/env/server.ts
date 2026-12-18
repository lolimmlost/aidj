import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

export const env = createEnv({
  server: {
    DATABASE_URL: z.string().url(),
    BETTER_AUTH_SECRET: z.string().min(32),
    VITE_BASE_URL: z.string().url(),
    NAVIDROME_URL: z.string().url(),
    NAVIDROME_USERNAME: z.string().min(1),
    NAVIDROME_PASSWORD: z.string().min(1),
    OLLAMA_URL: z.string().url(),
    LIDARR_URL: z.string().url(),
    LIDARR_API_KEY: z.string().min(1),
    // Optional OAuth providers
    GITHUB_CLIENT_ID: z.string().optional(),
    GITHUB_CLIENT_SECRET: z.string().optional(),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    // Optional Resend email service
    RESEND_API_KEY: z.string().optional(),
    RESEND_FROM_EMAIL: z.string().optional(),
    RESEND_FROM_NAME: z.string().optional(),
    RESEND_REPLY_TO: z.string().optional(),
    // Optional Sentry error monitoring (#607): unset or blank means no Sentry on the server.
    // The source map upload settings (SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT) are
    // build-time only and read in vite.config.ts.
    SENTRY_DSN: z.string().optional(),
    // Commit being deployed; Coolify sets it at build and runtime. Used as the Sentry release.
    SOURCE_COMMIT: z.string().optional(),
  },
  runtimeEnv: {
    DATABASE_URL: process.env.DATABASE_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    VITE_BASE_URL: process.env.VITE_BASE_URL,
    NAVIDROME_URL: process.env.NAVIDROME_URL,
    NAVIDROME_USERNAME: process.env.NAVIDROME_USERNAME,
    NAVIDROME_PASSWORD: process.env.NAVIDROME_PASSWORD,
    OLLAMA_URL: process.env.OLLAMA_URL,
    LIDARR_URL: process.env.LIDARR_URL,
    LIDARR_API_KEY: process.env.LIDARR_API_KEY,
    GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    RESEND_FROM_EMAIL: process.env.RESEND_FROM_EMAIL,
    RESEND_FROM_NAME: process.env.RESEND_FROM_NAME,
    RESEND_REPLY_TO: process.env.RESEND_REPLY_TO,
    SENTRY_DSN: process.env.SENTRY_DSN,
    SOURCE_COMMIT: process.env.SOURCE_COMMIT,
  },
});
