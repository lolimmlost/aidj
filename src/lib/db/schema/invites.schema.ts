import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { user } from './auth.schema';

/**
 * People who may create an account while sign-up is by invitation (INVITE_ONLY, see lib/auth/invite-only.ts).
 * Added by an admin in the app or on the Admin page, next to the fixed list in INVITE_EMAILS. Whether somebody
 * has joined isn't kept here: that is so when there is a user with this email.
 */
export const invites = pgTable('invites', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  /** Trimmed and in lower case, as Better Auth keeps a user's. */
  email: text('email').notNull().unique(),
  invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').$defaultFn(() => new Date()).notNull(),
});
