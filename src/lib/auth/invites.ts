/** The invites an admin gives in the app or on the Admin page. The switch and the fixed list are in invite-only.ts. */
import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '~/lib/db';
import { invites, user } from '~/lib/db/schema';
import { invitedEmails, type InviteEnv } from './invite-only';

export interface Invite {
  /** Null: from the server's settings (INVITE_EMAILS), can't be taken back here. */
  id: string | null;
  email: string;
  invitedAt: string | null;
  joinedAt: string | null;
}

export const cleanEmail = (email: unknown): string => (typeof email === 'string' ? email.trim().toLowerCase() : '');
export const isEmail = (email: string) => email.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;".]+$/.test(email);

/** Where somebody who is invited begins, with the address filled in. */
export const inviteLink = (email: string) => `${(process.env.VITE_BASE_URL ?? '').replace(/\/+$/, '')}/signup?email=${encodeURIComponent(email)}`;

/** Not when it can't be looked up: then only the server's own list counts. */
export async function isInvited(email: string | null | undefined): Promise<boolean> {
  const clean = cleanEmail(email);
  if (!clean) return false;
  try {
    return (await db.select({ id: invites.id }).from(invites).where(eq(invites.email, clean)).limit(1)).length > 0;
  } catch (error) {
    console.error('[invites] Could not look up an invite (has the migration been run?):', error instanceof Error ? error.message : error);
    return false;
  }
}

export async function listInvites(env: InviteEnv): Promise<Invite[]> {
  const rows = await db.select().from(invites).orderBy(desc(invites.createdAt));
  const fixed = [...invitedEmails(env)].filter((e) => !rows.some((r) => r.email === e));
  const emails = [...rows.map((r) => r.email), ...fixed];
  if (emails.length === 0) return [];
  const users = await db.select({ email: user.email, createdAt: user.createdAt }).from(user).where(inArray(user.email, emails));
  const joinedAt = (email: string) => users.find((u) => cleanEmail(u.email) === email)?.createdAt.toISOString() ?? null;
  return [
    ...rows.map((r) => ({ id: r.id, email: r.email, invitedAt: r.createdAt.toISOString(), joinedAt: joinedAt(r.email) })),
    ...fixed.map((email) => ({ id: null, email, invitedAt: null, joinedAt: joinedAt(email) })),
  ];
}

/** False when there is an account with this address already. Inviting somebody twice is fine. */
export async function addInvite(email: string, by: string): Promise<boolean> {
  if ((await db.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1)).length > 0) return false;
  await db.insert(invites).values({ email, invitedBy: by }).onConflictDoNothing({ target: invites.email });
  return true;
}

/** An account that was made with it stays. */
export async function removeInvite(id: string): Promise<boolean> {
  return (await db.delete(invites).where(eq(invites.id, id)).returning({ id: invites.id })).length > 0;
}
