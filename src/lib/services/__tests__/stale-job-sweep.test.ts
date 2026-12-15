import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  playlistDownloadJobs,
  playlistImportJobs,
} from '@/lib/db/schema/playlist-export.schema';
import { STALE_JOB_MESSAGE, sweepStaleJobs } from '../stale-job-sweep';

// The sweep takes its db as an argument; keep the real client out of the test.
vi.mock('@/lib/db', () => ({ db: {} }));

interface UpdateCall {
  table: unknown;
  values: Record<string, unknown>;
  where: SQL;
}

/** A fake db that records each update chain and answers `returning` with the given rows. */
function fakeDb(returned: { id: string }[][]) {
  const calls: UpdateCall[] = [];
  const db = {
    update: vi.fn((table: unknown) => {
      const call = { table } as UpdateCall;
      calls.push(call);
      const chain = {
        set(values: Record<string, unknown>) {
          call.values = values;
          return chain;
        },
        where(cond: SQL) {
          call.where = cond;
          return chain;
        },
        returning: vi.fn(async () => returned.shift() ?? []),
      };
      return chain;
    }),
  };
  return { db: db as unknown as Parameters<typeof sweepStaleJobs>[0], calls };
}

const dialect = new PgDialect();
const render = (cond: SQL) => dialect.sqlToQuery(cond);

const NOW = new Date('2026-12-14T12:00:00Z');
const SIX_HOURS_AGO = new Date('2026-12-14T06:00:00Z');

describe('sweepStaleJobs (#423)', () => {
  it('marks processing download and import jobs older than 6 h as failed and returns the counts', async () => {
    const { db, calls } = fakeDb([[{ id: 'd1' }, { id: 'd2' }], [{ id: 'i1' }]]);

    const result = await sweepStaleJobs(db, { now: NOW });

    expect(result).toEqual({ downloadJobs: 2, importJobs: 1, cutoff: SIX_HOURS_AGO });
    expect(calls.map((c) => c.table)).toEqual([playlistDownloadJobs, playlistImportJobs]);

    for (const call of calls) {
      expect(call.values).toEqual({
        status: 'failed',
        errorMessage: STALE_JOB_MESSAGE,
        completedAt: NOW,
      });
    }
    expect(STALE_JOB_MESSAGE).toBe('interrupted (server restart)');
  });

  it('only targets rows still processing and created before the cutoff', async () => {
    const { db, calls } = fakeDb([[], []]);

    await sweepStaleJobs(db, { now: NOW });

    const [downloads, imports] = calls.map((c) => render(c.where));
    expect(downloads.sql).toBe(
      '("playlist_download_jobs"."status" = $1 and "playlist_download_jobs"."created_at" < $2)',
    );
    expect(imports.sql).toBe(
      '("playlist_import_jobs"."status" = $1 and "playlist_import_jobs"."created_at" < $2)',
    );
    // Rows created after the cutoff (younger than 6 h) fall outside `created_at < cutoff`.
    expect(downloads.params).toEqual(['processing', SIX_HOURS_AGO.toISOString()]);
    expect(imports.params).toEqual(['processing', SIX_HOURS_AGO.toISOString()]);
  });

  it('takes a different cutoff', async () => {
    const { db, calls } = fakeDb([[], []]);

    const result = await sweepStaleJobs(db, { now: NOW, olderThanHours: 1 });

    expect(result).toEqual({
      downloadJobs: 0,
      importJobs: 0,
      cutoff: new Date('2026-12-14T11:00:00Z'),
    });
    expect(render(calls[0].where).params).toEqual(['processing', '2026-12-14T11:00:00.000Z']);
  });
});
