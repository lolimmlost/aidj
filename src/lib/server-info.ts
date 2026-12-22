/**
 * What `GET /api/server-info` tells an app before it signs in (#554): which server this is, which
 * version it runs, and which sign-in methods and features it offers. The iOS server picker calls it
 * to check that a typed address is an AIDJ server, show the server's name before login, and refuse a
 * server that's too old (or an app that's too old for the server).
 *
 * Pure: takes the env values and build info so it can be tested without a server. Booleans, names and
 * version strings only: never a secret, an address, a client id or a user count.
 */
import { getAuthOptions, type AuthOptionsEnv } from "~/lib/auth/auth-options";
import { inviteOnlyEnabled, type InviteEnv } from "~/lib/auth/invite-only";

/**
 * The shape of this response. Raise it only for a change an older app would misread (a field removed,
 * renamed or retyped); new fields don't need a bump.
 */
export const SERVER_INFO_API_VERSION = 1;

export interface ServerInfoEnv extends AuthOptionsEnv, InviteEnv {
  /** Shown in the app's server picker, e.g. "Juan's AIDJ". Default "AIDJ". */
  AIDJ_SERVER_NAME?: string;
  /** Oldest iOS app version this server works with, e.g. "1.0.0". Unset: any. */
  AIDJ_MIN_APP_VERSION?: string;
  /** Public demo mode (#535). */
  VITE_DEMO_MODE?: string;
  MUSIC_ASSISTANT_URL?: string;
  MUSIC_ASSISTANT_TOKEN?: string;
}

export interface BuildInfo {
  version: string;
  commit: string;
}

export interface ServerInfo {
  /** Always "aidj", so the app can tell an AIDJ server from any other page that answers JSON. */
  app: "aidj";
  name: string;
  version: string;
  /** Short commit of the build, or "dev". */
  commit: string;
  apiVersion: number;
  auth: {
    email: boolean;
    github: boolean;
    google: boolean;
    apple: boolean;
    /** Email one-time codes for two-step sign-in. */
    emailCodes: boolean;
  };
  inviteOnly: boolean;
  demo: boolean;
  features: {
    /** House speakers through Music Assistant (#244). */
    speakers: boolean;
  };
  /** Oldest app version this server works with, or null for any. */
  minAppVersion: string | null;
}

const filled = (v: string | undefined) => !!v && v.trim().length > 0;
const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v ?? "").trim());
const SEMVER = /^\d+\.\d+\.\d+$/;

export function buildServerInfo(e: ServerInfoEnv, build: BuildInfo): ServerInfo {
  const auth = getAuthOptions(e);
  const name = (e.AIDJ_SERVER_NAME ?? "").trim().slice(0, 60);
  const minApp = (e.AIDJ_MIN_APP_VERSION ?? "").trim();
  const commit = build.commit.trim();
  return {
    app: "aidj",
    name: name || "AIDJ",
    version: build.version,
    commit: /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 7) : "dev",
    apiVersion: SERVER_INFO_API_VERSION,
    auth: {
      email: true,
      github: auth.github,
      google: auth.google,
      apple: false,
      emailCodes: auth.emailOtp,
    },
    inviteOnly: inviteOnlyEnabled(e),
    demo: truthy(e.VITE_DEMO_MODE),
    features: {
      speakers: filled(e.MUSIC_ASSISTANT_URL) && filled(e.MUSIC_ASSISTANT_TOKEN),
    },
    minAppVersion: SEMVER.test(minApp) ? minApp : null,
  };
}
