import { createServerOnlyFn } from "@tanstack/react-start";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { admin, twoFactor } from "better-auth/plugins";
import { APIError } from "better-auth/api";

import { env } from "~/env/server";
import { db } from "~/lib/db";
import {
  sendPasswordResetEmail,
  sendTwoFactorCodeEmail,
  sendVerificationEmail,
} from "~/lib/email/auth-emails";
import { appBearer, appSession } from "~/lib/auth/app-session";
import { buildSocialProviders, getAuthOptions } from "~/lib/auth/auth-options";
import { INVITE_ONLY_MESSAGE, mayCreateAccount } from "~/lib/auth/invite-only";
import { isInvited } from "~/lib/auth/invites";

// Email one-time codes are offered as a 2FA method only when a working sender
// is configured (see getAuthOptions); otherwise /two-factor/send-otp answers
// OTP_NOT_CONFIGURED and the sign-in page hides the option.
const EMAIL_OTP_PERIOD_MINUTES = 3;

const getAuthConfig = createServerOnlyFn(() =>
  betterAuth({
    baseURL: env.VITE_BASE_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, {
      provider: "pg",
    }),

    // Invite-only (INVITE_ONLY, INVITE_EMAILS and an admin's invites; see invite-only.ts, invites.ts): every path that creates a user
    // (email sign-up, /api/auth/register, a first GitHub/Google sign-in) passes through this hook.
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            if (!mayCreateAccount(user.email, process.env, ctx?.path) && !(await isInvited(user.email))) {
              console.warn(`[auth] Sign-up refused (invite-only): ${user.email} via ${ctx?.path ?? "unknown"}`);
              throw new APIError("FORBIDDEN", { message: INVITE_ONLY_MESSAGE, code: "INVITE_ONLY" });
            }
          },
        },
      },
    },

    // https://www.better-auth.com/docs/concepts/session-management
    session: {
      expiresIn: 60 * 60 * 24, // 1 day (seconds)
      updateAge: 60 * 60, // refresh session token every 1 hour
    },

    // Cookie configuration for Cloudflare tunnel / reverse proxy
    // https://www.better-auth.com/docs/concepts/cookies
    advanced: {
      defaultCookieAttributes: {
        sameSite: "none" as const,
        secure: true,
        httpOnly: true,
        path: "/",
      },
      // better-auth 1.6+ ignores multi-hop X-Forwarded-For, so behind Cloudflare + Traefik every
      // user would share one rate-limit bucket (one person's failed logins lock out everyone) and
      // session IPs would be blank. Cloudflare's header is the real client; else strip our own
      // private-network proxy hops. Same setup as mc-server-list (666f0d6).
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
        trustedProxies: ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"],
      },
    },

    // https://www.better-auth.com/docs/integrations/tanstack#usage-tips
    plugins: [
      tanstackStartCookies(),
      admin(),
      twoFactor({
        issuer: "AIDJ",
        totpOptions: {
          digits: 6,
          period: 30,
        },
        backupCodeOptions: {
          length: 10,
        },
        ...(getAuthOptions(env).emailOtp && {
          otpOptions: {
            period: EMAIL_OTP_PERIOD_MINUTES,
            sendOTP: async ({ user, otp }) => {
              const result = await sendTwoFactorCodeEmail({
                email: user.email,
                name: user.name,
                code: otp,
                expiresIn: `${EMAIL_OTP_PERIOD_MINUTES} minutes`,
              });
              if (!result.success) {
                console.error(`[2FA] Email code not sent to ${user.email}: ${result.error}`);
              }
            },
          },
        }),
      }),
      // The iPhone app signs in with a token (app-session.ts). After twoFactor(): see there.
      appSession(),
      appBearer(),
    ],

    // Configure trusted origins
    trustedOrigins: [
      env.VITE_BASE_URL || "",
      // Include localhost in development
      ...(process.env.NODE_ENV === "development"
        ? ["http://localhost:3003", "http://127.0.0.1:3003"]
        : []
      ),
    ].filter(Boolean),

    // https://www.better-auth.com/docs/concepts/session-management#session-caching
    // NOTE: cookieCache is disabled because it doesn't work with tanstackStartCookies
    // See: https://github.com/better-auth/better-auth/issues/5639

    // https://www.better-auth.com/docs/concepts/oauth
    // Only providers whose credentials are set (see auth-options.ts, which the
    // login page reads too, so buttons and providers can't disagree).
    ...(buildSocialProviders(env) && { socialProviders: buildSocialProviders(env) }),

    // https://www.better-auth.com/docs/authentication/email-password
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ user, url }) => {
        await sendPasswordResetEmail({
          email: user.email,
          name: user.name,
          resetUrl: url,
        });
      },
    },

    // https://www.better-auth.com/docs/concepts/email-verification
    emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        await sendVerificationEmail({
          email: user.email,
          name: user.name,
          verificationUrl: url,
        });
      },
      sendOnSignUp: true,
    },
  }),
);

export const auth = getAuthConfig();
