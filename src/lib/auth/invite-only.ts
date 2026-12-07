/**
 * Invite-only sign-up. With INVITE_ONLY=true, a new account is created only for an email on the
 * INVITE_EMAILS list (comma or whitespace separated, case-insensitive). Applies to every way an
 * account gets created: email sign-up, /api/auth/register, and a first GitHub/Google sign-in.
 * Existing accounts sign in as before, and an admin can still create users from the admin plugin.
 *
 * Pure: takes the env values so it can be tested without a server.
 */

export interface InviteEnv {
  INVITE_ONLY?: string;
  INVITE_EMAILS?: string;
}

/** better-auth endpoints that create a user on an admin's behalf: never gated. */
const ADMIN_PATHS = new Set(["/admin/create-user"]);

export const INVITE_ONLY_MESSAGE = "AIDJ is invite-only right now. Use the email address your invite was sent to.";

export function inviteOnlyEnabled(e: InviteEnv): boolean {
  return /^(1|true|yes|on)$/i.test((e.INVITE_ONLY ?? "").trim());
}

export function invitedEmails(e: InviteEnv): Set<string> {
  return new Set(
    (e.INVITE_EMAILS ?? "")
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** May this new account be created? `path` is the better-auth endpoint creating it, when known. */
export function mayCreateAccount(email: string | null | undefined, e: InviteEnv, path?: string): boolean {
  if (!inviteOnlyEnabled(e)) return true;
  if (path && ADMIN_PATHS.has(path)) return true;
  const normalised = (email ?? "").trim().toLowerCase();
  return normalised.length > 0 && invitedEmails(e).has(normalised);
}
