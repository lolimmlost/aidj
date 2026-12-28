/**
 * Per-User Navidrome Account Service
 *
 * Creates and manages individual Navidrome accounts for each AIDJ user.
 * User-scoped operations (stars, playlists, scrobbles) use per-user credentials,
 * while shared operations (library browsing, search, streaming) use the admin account.
 *
 * Uses Navidrome's native REST API (POST /api/user) for user creation,
 * since the Subsonic `createUser` endpoint is not implemented in Navidrome.
 */

import { eq } from 'drizzle-orm';
import { singleFlight } from '@/lib/utils/single-flight';
import { db } from '../db';
import { navidromeUsers, user } from '../db/schema';
import { getConfig } from '../config/config';
import { md5Pure, getAuthToken } from './navidrome';
import { ServiceError } from '../utils';

// ============================================================================
// Types
// ============================================================================

export interface SubsonicCreds {
  username: string;
  token: string;  // md5(password + salt)
  salt: string;
}

// ============================================================================
// In-memory cache for per-user creds
// ============================================================================

const credsCache = new Map<string, { creds: SubsonicCreds; expiresAt: number }>();
const CACHE_TTL = 60 * 60 * 1000; // 1 hour TTL

function getCachedCreds(userId: string): SubsonicCreds | null {
  const entry = credsCache.get(userId);
  if (entry && Date.now() < entry.expiresAt) {
    return entry.creds;
  }
  if (entry) {
    credsCache.delete(userId);
  }
  return null;
}

function setCachedCreds(userId: string, creds: SubsonicCreds): void {
  credsCache.set(userId, { creds, expiresAt: Date.now() + CACHE_TTL });
}

// ============================================================================
// Admin account sharing
// ============================================================================

/**
 * Build Subsonic creds for the shared Navidrome admin account (NAVIDROME_USERNAME).
 * Subsonic auth accepts any client-chosen salt, so we compute a fresh token+salt
 * from the configured admin password on demand.
 */
function getAdminSubsonicCreds(): SubsonicCreds {
  const config = getConfig();
  if (!config.navidromeUsername || !config.navidromePassword) {
    throw new ServiceError('NAVIDROME_CONFIG_ERROR', 'Navidrome admin credentials incomplete');
  }
  const salt = crypto.randomUUID().replace(/-/g, '');
  return {
    username: config.navidromeUsername,
    token: md5Pure(config.navidromePassword + salt),
    salt,
  };
}

/** Whether the AIDJ user is an admin (better-auth `role` column). */
async function isAdminUser(appUserId: string): Promise<boolean> {
  const row = await db
    .select({ role: user.role })
    .from(user)
    .where(eq(user.id, appUserId))
    .limit(1)
    .then(rows => rows[0]);
  return row?.role === 'admin';
}

// ============================================================================
// Core Functions
// ============================================================================

/**
 * Create a Navidrome account for an AIDJ user.
 * Uses Navidrome's native REST API (POST /api/user) with admin JWT auth.
 * The Subsonic `createUser` endpoint is not implemented in Navidrome.
 */
export async function createNavidromeUser(
  appUserId: string,
  displayName: string,
  email: string
): Promise<void> {
  const config = getConfig();
  if (!config.navidromeUrl) {
    throw new ServiceError('NAVIDROME_CONFIG_ERROR', 'Navidrome URL not configured');
  }

  // Generate username: sanitize displayName + _aidj suffix
  let username = displayName
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .substring(0, 20);
  username = `${username}_aidj`;

  // Generate random password (32-char hex)
  const passwordBytes = new Uint8Array(16);
  crypto.getRandomValues(passwordBytes);
  const password = Array.from(passwordBytes, b => b.toString(16).padStart(2, '0')).join('');

  // Get admin JWT token for native API auth
  const adminToken = await getAuthToken();

  // Call Navidrome native REST API to create user
  const createUserUrl = `${config.navidromeUrl}/api/user`;

  let response: Response;
  try {
    response = await fetch(createUserUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nd-authorization': `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        userName: username,
        name: displayName,
        email: email || `${username}@aidj.local`,
        password: password,
        isAdmin: false,
      }),
    });
  } catch (error) {
    throw new ServiceError(
      'NAVIDROME_API_ERROR',
      `Failed to create Navidrome user: ${error instanceof Error ? error.message : 'Network error'}`
    );
  }

  // Handle username conflict (409 Conflict) — append random suffix and retry
  if (response.status === 409 || response.status === 422) {
    const suffix = Math.random().toString(36).substring(2, 6);
    username = `${username.substring(0, 16)}_${suffix}_aidj`;

    const retryResponse = await fetch(createUserUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nd-authorization': `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        userName: username,
        name: displayName,
        email: email || `${username}@aidj.local`,
        password: password,
        isAdmin: false,
      }),
    });

    if (!retryResponse.ok) {
      const retryBody = await retryResponse.text().catch(() => '');
      throw new ServiceError(
        'NAVIDROME_API_ERROR',
        `Failed to create Navidrome user (retry): ${retryResponse.status} ${retryBody}`
      );
    }
  } else if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new ServiceError(
      'NAVIDROME_API_ERROR',
      `Navidrome createUser failed: ${response.status} ${body}`
    );
  }

  // Compute Subsonic token+salt for the new user
  const userSalt = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
  const userToken = md5Pure(password + userSalt);

  // Store in DB
  await db.insert(navidromeUsers).values({
    userId: appUserId,
    navidromeUsername: username,
    navidromePassword: password,
    navidromeSalt: userSalt,
    navidromeToken: userToken,
  });

  // Cache the creds
  setCachedCreds(appUserId, { username, token: userToken, salt: userSalt });

  console.log(`🎵 Created Navidrome account "${username}" for user ${appUserId}`);
}

/**
 * Get Navidrome credentials for a user.
 * Returns null if the user doesn't have a Navidrome account.
 */
export async function getNavidromeUserCreds(appUserId: string): Promise<SubsonicCreds | null> {
  // Check cache first
  const cached = getCachedCreds(appUserId);
  if (cached) return cached;

  // Admin users share the existing Navidrome admin account (NAVIDROME_USERNAME)
  // rather than getting an isolated `*_aidj` shadow account — otherwise their
  // AIDJ stars/playlists/scrobbles land on an account they never log into,
  // diverging from the library they manage directly in Navidrome.
  if (await isAdminUser(appUserId)) {
    const adminCreds = getAdminSubsonicCreds();
    setCachedCreds(appUserId, adminCreds);
    return adminCreds;
  }

  // Query DB
  const record = await db
    .select()
    .from(navidromeUsers)
    .where(eq(navidromeUsers.userId, appUserId))
    .limit(1)
    .then(rows => rows[0]);

  if (!record) return null;

  const creds: SubsonicCreds = {
    username: record.navidromeUsername,
    token: record.navidromeToken,
    salt: record.navidromeSalt,
  };

  setCachedCreds(appUserId, creds);
  return creds;
}

/**
 * Ensure a Navidrome account exists for the user. Creates one if needed.
 * Idempotent — safe to call on every user-scoped operation.
 */
// One creation per user at a time: a new account's first page fires several user-scoped requests
// at once, and without this each saw "no account", raced to create it, and all but one failed
// (username conflict) with NAVIDROME_USER_UNAVAILABLE (503).
const ensureInFlight = new Map<string, Promise<SubsonicCreds>>();

export function ensureNavidromeUser(
  appUserId: string,
  name: string,
  email: string
): Promise<SubsonicCreds> {
  return singleFlight(ensureInFlight, appUserId, () => ensureNavidromeUserOnce(appUserId, name, email));
}

async function ensureNavidromeUserOnce(
  appUserId: string,
  name: string,
  email: string
): Promise<SubsonicCreds> {
  const existing = await getNavidromeUserCreds(appUserId);
  if (existing) return existing;

  // Create the account
  await createNavidromeUser(appUserId, name, email);

  // Fetch freshly created creds
  const creds = await getNavidromeUserCreds(appUserId);
  if (!creds) {
    throw new ServiceError(
      'NAVIDROME_USER_ERROR',
      'Failed to retrieve Navidrome credentials after creation'
    );
  }

  return creds;
}

/**
 * Build URLSearchParams for Subsonic API auth using per-user creds.
 */
export function buildSubsonicParams(creds: SubsonicCreds): URLSearchParams {
  return new URLSearchParams({
    u: creds.username,
    t: creds.token,
    s: creds.salt,
    v: '1.16.1',
    c: 'aidj',
    f: 'json',
  });
}

// ============================================================================
// Acting as the user in Navidrome's own API (smart playlists)
// ============================================================================

/**
 * Who a smart playlist belongs to in Navidrome. Navidrome evaluates "loved", play count
 * and rating rules for the playlist's owner: created with the admin token, every
 * user's smart playlist used the admin's likes and plays.
 */
export interface NavidromeOwner {
  /** Navidrome native API token (x-nd-authorization). */
  token: string;
  /** Subsonic creds, to read the playlist back. */
  creds: SubsonicCreds;
}

const jwtCache = new Map<string, { token: string; expires: number }>();
const JWT_KEEP_MS = 60 * 60 * 1000;

/**
 * The user's own Navidrome login, or undefined for an AIDJ admin (admins use the
 * Navidrome admin account, which is theirs: the admin token is already right).
 */
export async function navidromeOwner(appUser: { id: string; name: string; email: string }): Promise<NavidromeOwner | undefined> {
  if (await isAdminUser(appUser.id)) return undefined;
  const creds = await ensureNavidromeUser(appUser.id, appUser.name, appUser.email);
  const cached = jwtCache.get(appUser.id);
  if (cached && cached.expires > Date.now()) return { token: cached.token, creds };

  const record = await db.select().from(navidromeUsers).where(eq(navidromeUsers.userId, appUser.id)).limit(1).then(r => r[0]);
  if (!record) throw new ServiceError('NAVIDROME_USER_ERROR', 'No Navidrome account for this user');
  const config = getConfig();
  const res = await fetch(`${config.navidromeUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: record.navidromeUsername, password: record.navidromePassword }),
  });
  if (!res.ok) throw new ServiceError('NAVIDROME_USER_ERROR', `Navidrome login failed for the user: ${res.status}`);
  const { token } = await res.json() as { token?: string };
  if (!token) throw new ServiceError('NAVIDROME_USER_ERROR', 'Navidrome login returned no token');
  jwtCache.set(appUser.id, { token, expires: Date.now() + JWT_KEEP_MS });
  return { token, creds };
}
