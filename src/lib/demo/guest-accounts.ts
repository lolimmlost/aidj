/**
 * Demo guest accounts (server only): create one per visitor, delete them once they expire.
 * See demo-mode.ts for why each visitor gets their own account.
 */
import { and, gt, gte, inArray, like, lt, notExists, sql } from 'drizzle-orm';
import { getConfig } from '~/lib/config/config';
import { db } from '~/lib/db';
import { navidromeUsers, playlistSongs, session, user, userPlaylists, userPreferences } from '~/lib/db/schema';
import { createDefaultPreferences } from '~/lib/utils/preference-merge';
import { formatArtistTitle } from '~/lib/utils/song-artist-title';
import topshelf from './topshelf-playlist.json';
import { getAuthToken } from '~/lib/services/navidrome';
import { GUEST_EMAIL_DOMAIN, GUEST_TTL_MS } from './demo-mode';
import { buildSnapshots, writeSnapshots } from './guest-snapshot';

const MAX_GUESTS_PER_DAY = Number(process.env.DEMO_MAX_GUESTS_PER_DAY || 500);

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Guests created in the last day: a ceiling so a script can't fill the database. */
export async function guestCapReached(): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(user)
    .where(and(like(user.email, `%@${GUEST_EMAIL_DOMAIN}`), gte(user.createdAt, since)));
  return (row?.n ?? 0) >= MAX_GUESTS_PER_DAY;
}

/** A fresh guest identity; the password is never shown to anyone. */
export function newGuestIdentity() {
  const id = hex(4);
  return { email: `guest-${id}@${GUEST_EMAIL_DOMAIN}`, password: hex(24), name: `Guest ${id.slice(0, 4).toUpperCase()}` };
}

/**
 * A new guest's starting point: demo preferences, and the TOPSHELF BEATZ playlist (every beat, newest first), in the app
 * and mirrored to Navidrome so the Lab lists it as a crate too. Best effort: a guest without it still works.
 */
/**
 * Everything that makes AIDJ AIDJ is on for guests: AI DJ with queue seeding, DJ matching (BPM/key/energy,
 * from AudioMuse), crossfade, and autoplay that keeps going when the queue ends. Recommendations stay
 * inside the library (sourceMode 'library'): the demo can't download, so suggestions from outside it
 * would be dead ends. In-browser BPM analysis stays off: AudioMuse already has every track's tempo.
 */
export const GUEST_PREFERENCES = {
  recommendationSettings: {
    aiEnabled: true,
    aiDJEnabled: true,
    aiDJSeedQueueEnabled: true,
    aiDJUseCurrentContext: true,
    djMatchingEnabled: true,
    harmonicMixingEnabled: true,
    harmonicMixingMode: 'flexible',
    useFeedbackForPersonalization: true,
    styleBasedPlaylists: true,
    enableSeasonalRecommendations: true,
    sourceMode: 'library',
    autoplayEnabled: true,
    autoplayBlendMode: 'crossfade',
    autoplayTransitionDuration: 6,
    autoplaySmartTransitions: true,
  },
  playbackSettings: { crossfadeDuration: 6, autoplayNext: true },
} as const;

export async function seedGuestLibrary(userId: string, name = 'Guest', email = ''): Promise<void> {
  const now = new Date();
  // the guest's own Navidrome account, before their first page asks for stars and playlists
  try {
    const { ensureNavidromeUser } = await import('~/lib/services/navidrome-users');
    await ensureNavidromeUser(userId, name, email);
  } catch (err) {
    console.warn('[Demo] Guest Navidrome account not ready yet (created on first use):', err);
  }
  // what makes AIDJ different is on from the first song: the AI DJ (seeding picks through the queue)
  // and the crossfade; the taste onboarding is skipped (its Last.fm step has nothing to talk to here)
  const prefs = createDefaultPreferences(userId, GUEST_PREFERENCES as Parameters<typeof createDefaultPreferences>[1]);
  await db
    .insert(userPreferences)
    .values({ ...prefs, onboardingStatus: { completed: false, skipped: true, skippedAt: now.toISOString() } } as unknown as typeof userPreferences.$inferInsert)
    .onConflictDoNothing();
  const playlistId = crypto.randomUUID();
  await db.insert(userPlaylists).values({
    id: playlistId,
    userId,
    name: topshelf.name,
    description: topshelf.description,
    songCount: topshelf.songs.length,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(playlistSongs).values(
    topshelf.songs.map((song, position) => ({
      playlistId,
      songId: song.id,
      songArtistTitle: formatArtistTitle(song.artist, song.title),
      position,
      addedAt: now,
    })),
  );
  const { ensurePlaylistOnNavidrome } = await import('~/lib/services/playlist-navidrome-mirror');
  void ensurePlaylistOnNavidrome(playlistId, userId).catch(() => {});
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
 * Delete guests older than GUEST_TTL_MS, but not somebody who uses the iPhone app: a browser's session has a
 * day at most, the app's has 90 from its last use, so one with more than two days left is the app's. Gone are their Navidrome accounts, rows in tables that keep a
 * user_id without a foreign key, then the users themselves (everything else cascades).
 */
export async function deleteExpiredGuests(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - GUEST_TTL_MS);
  const inTheApp = db
    .select({ id: session.id })
    .from(session)
    .where(and(sql`${session.userId} = ${user.id}`, gt(session.expiresAt, new Date(now + 2 * 24 * 60 * 60 * 1000))));
  const expired = await db
    .select({ id: user.id })
    .from(user)
    .where(and(like(user.email, `%@${GUEST_EMAIL_DOMAIN}`), lt(user.createdAt, cutoff), notExists(inTheApp), sql`coalesce(${user.role}, 'user') <> 'admin'`));
  if (expired.length === 0) return 0;
  const ids = expired.map((u) => u.id);

  const tables = await db.execute<{ table_name: string }>(sql`
    select c.table_name from information_schema.columns c
    join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and c.column_name = 'user_id' and t.table_type = 'BASE TABLE'`);
  const rows = (Array.isArray(tables) ? tables : (tables as { rows: { table_name: string }[] }).rows) as { table_name: string }[];

  // Snapshot what these guests did before anything is deleted; if it can't be written, keep them
  // for the next run rather than lose it.
  try {
    const asRows = (r: unknown) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as Record<string, unknown>[];
    const byTable: Record<string, Record<string, unknown>[]> = {};
    for (const { table_name } of rows) {
      byTable[table_name] = asRows(await db.execute(sql`select * from ${sql.identifier(table_name)} where user_id in ${ids}`));
    }
    // playlist contents hang off the playlist, not the user
    byTable.playlist_songs = asRows(await db.execute(sql`
      select ps.*, up.user_id from playlist_songs ps join user_playlists up on up.id = ps.playlist_id where up.user_id in ${ids}`));
    const users = asRows(await db.execute(sql`select id, name, created_at, updated_at from "user" where id in ${ids}`));
    const file = await writeSnapshots(buildSnapshots(users, byTable));
    console.log(`[Demo] Snapshotted ${users.length} expiring guest(s) to ${file}`);
  } catch (err) {
    console.warn('[Demo] Guest snapshot failed; keeping the guests until the next run:', err);
    return 0;
  }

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

  for (const { table_name } of rows) {
    await db.execute(sql`delete from ${sql.identifier(table_name)} where user_id in ${ids}`);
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
