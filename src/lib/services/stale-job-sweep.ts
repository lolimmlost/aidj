/**
 * Stale job sweep (#423)
 *
 * Playlist download and import jobs run fire-and-forget inside the app
 * process. A redeploy or crash mid-job kills the work but leaves its row at
 * `processing` forever, so the UI shows a job that will never finish.
 *
 * On boot, `sweepStaleJobs` marks `processing` rows older than the cutoff as
 * `failed` with a clear message and `completed_at` set. Rows younger than the
 * cutoff are left alone. The durable fix (jobs that resume) is #416.
 */
import { and, eq, lt } from 'drizzle-orm';
import type { db as appDb } from '@/lib/db';
import {
  playlistDownloadJobs,
  playlistImportJobs,
} from '@/lib/db/schema/playlist-export.schema';

export const STALE_JOB_MESSAGE = 'interrupted (server restart)';
export const DEFAULT_STALE_JOB_HOURS = 6;

type Database = Pick<typeof appDb, 'update'>;

export interface SweepStaleJobsOptions {
  /** Jobs still `processing` after this many hours count as dead. Default 6. */
  olderThanHours?: number;
  /** Clock override for tests. */
  now?: Date;
}

export interface SweepStaleJobsResult {
  downloadJobs: number;
  importJobs: number;
  cutoff: Date;
}

export async function sweepStaleJobs(
  db: Database,
  { olderThanHours = DEFAULT_STALE_JOB_HOURS, now = new Date() }: SweepStaleJobsOptions = {},
): Promise<SweepStaleJobsResult> {
  const cutoff = new Date(now.getTime() - olderThanHours * 60 * 60 * 1000);

  const downloads = await db
    .update(playlistDownloadJobs)
    .set({
      status: 'failed',
      errorMessage: STALE_JOB_MESSAGE,
      completedAt: now,
    })
    .where(
      and(
        eq(playlistDownloadJobs.status, 'processing'),
        lt(playlistDownloadJobs.createdAt, cutoff),
      ),
    )
    .returning({ id: playlistDownloadJobs.id });

  const imports = await db
    .update(playlistImportJobs)
    .set({
      status: 'failed',
      errorMessage: STALE_JOB_MESSAGE,
      completedAt: now,
    })
    .where(
      and(
        eq(playlistImportJobs.status, 'processing'),
        lt(playlistImportJobs.createdAt, cutoff),
      ),
    )
    .returning({ id: playlistImportJobs.id });

  return { downloadJobs: downloads.length, importJobs: imports.length, cutoff };
}
