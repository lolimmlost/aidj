/**
 * Demo guest accounts (server only): create one per visitor, delete them once they expire.
 * See demo-mode.ts for why each visitor gets their own account.
 */
import { and, inArray, like, lt, sql } from 'drizzle-orm';
import { getConfig } from '~/lib/config/config';
import { db } from '~/lib/db';
import { navidromeUsers, user } from '~/lib/db/schema';
import { getAuthToken } from '~/lib/services/navidrome';
import { GUEST_EMAIL_DOMAIN, GUEST_TTL_MS } from './demo-mode';

const MAX_GUESTS_PER_DAY = Number(process.env.DEMO_MAX_GUESTS_PER_DAY || 500);

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Guests created in the last day: a ceiling so a script can't fill the database. */
export async function guestCapReached(): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(user)
    .where(and(like(user.email, `%@${GUEST_EMAIL_DOMAIN}`), sql`${user.createdAt} >= ${since}`));
  return (row?.n ?? 0) >= MAX_GUESTS_PER_DAY;
}

/** A fresh guest identity; the password is never shown to anyone. */
export function newGuestIdentity() {
  const id = hex(4);
  return { email: `guest-${id}@${GUEST_EMAIL_DOMAIN}`, password: hex(24), name: `Guest ${id.slice(0, 4).toUpperCase()}` };
}

/** Remove a guest's Navidrome account (their stars, playlists and play counts live there). */
async function deleteNavidromeAccounts(usernames: string[]): Promise<void> {
  if (usernames.length === 0) return;
  const { navidromeUrl } = getConfig();
  if (!navidromeUrl) return;
  const token = await getAuthToken();
  const headers = { 'x-nd-authorization': `Bearer ${token}` };
  const res = await fetch(`${navidromeUrl}/api/user?_start=0&_end=10000`, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Navidrome user list failed: HTTP ${res.status}`);
  const all = (await res.json()) as { id: string; userName: string; isAdmin?: boolean }[];
  const wanted = new Set(usernames);
  for (const u of all) {
    if (!wanted.has(u.userName) || u.isAdmin) continue;
    const del = await fetch(`${navidromeUrl}/api/user/${encodeURIComponent(u.id)}`, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!del.ok) console.warn(`[Demo] Could not delete Navidrome user ${u.userName}: HTTP ${del.status}`);
  }
}

/**
 * Delete guests older than GUEST_TTL_MS: their Navidrome accounts, rows in tables that keep a
 * user_id without a foreign key, then the users themselves (everything else cascades).
 */
export async function deleteExpiredGuests(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - GUEST_TTL_MS);
  const expired = await db
    .select({ id: user.id })
    .from(user)
    .where(and(like(user.email, `%@${GUEST_EMAIL_DOMAIN}`), lt(user.createdAt, cutoff), sql`coalesce(${user.role}, 'user') <> 'admin'`));
  if (expired.length === 0) return 0;
  const ids = expired.map((u) => u.id);

  const nd = await db
    .select({ username: navidromeUsers.navidromeUsername })
    .from(navidromeUsers)
    .where(inArray(navidromeUsers.userId, ids));
  try {
    await deleteNavidromeAccounts(nd.map((r) => r.username));
  } catch (err) {
    console.warn('[Demo] Navidrome guest cleanup failed (will retry next run):', err);
    return 0; // keep the users so their Navidrome names stay known for the retry
  }

  const tables = await db.execute<{ table_name: string }>(sql`
    select c.table_name from information_schema.columns c
    join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and c.column_name = 'user_id' and t.table_type = 'BASE TABLE'`);
  const rows = (Array.isArray(tables) ? tables : (tables as { rows: { table_name: string }[] }).rows) as { table_name: string }[];
  for (const { table_name } of rows) {
    await db.execute(sql`delete from ${sql.identifier(table_name)} where user_id = any(${ids})`);
  }
  await db.delete(user).where(inArray(user.id, ids));
  return ids.length;
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Run the cleanup now and then hourly. */
export function startGuestCleanup(): void {
  if (timer) return;
  const run = () =>
    deleteExpiredGuests()
      .then((n) => n > 0 && console.log(`[Demo] Deleted ${n} expired guest account(s)`))
      .catch((err) => console.error('[Demo] Guest cleanup failed:', err));
  void run();
  timer = setInterval(run, 60 * 60 * 1000);
  timer.unref?.();
}
