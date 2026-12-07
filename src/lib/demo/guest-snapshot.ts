/**
 * Demo guest snapshots: before the cleanup deletes an expired guest, everything that guest did is
 * appended as one JSON line to <DEMO_SNAPSHOT_DIR>/<yyyy-mm-dd>.jsonl (default /storage/guest-snapshots,
 * the demo's persistent volume). Secrets and network addresses are stripped first (see redactRow).
 */
import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';

/** Column names never written to a snapshot: credentials, tokens, and IP addresses. */
const SECRET = /pass(word)?|token|secret|salt|hash|key|credential|cookie|ip_?address/i;

export function redactRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (!SECRET.test(k)) out[k] = v;
  return out;
}

export interface GuestSnapshot {
  snapshotAt: string;
  user: Record<string, unknown>;
  tables: Record<string, Record<string, unknown>[]>;
}

/** Group rows from each table by their owner, one snapshot per guest (guests with no rows still get one). */
export function buildSnapshots(
  users: Record<string, unknown>[],
  byTable: Record<string, Record<string, unknown>[]>,
  now = new Date(),
): GuestSnapshot[] {
  return users.map((u) => {
    const tables: GuestSnapshot['tables'] = {};
    for (const [t, rows] of Object.entries(byTable)) {
      const mine = rows.filter((r) => (r.user_id ?? r.owner_id) === u.id).map(redactRow);
      if (mine.length) tables[t] = mine;
    }
    return { snapshotAt: now.toISOString(), user: redactRow(u), tables };
  });
}

export async function writeSnapshots(snaps: GuestSnapshot[], dir = process.env.DEMO_SNAPSHOT_DIR || '/storage/guest-snapshots'): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${(snaps[0]?.snapshotAt ?? new Date().toISOString()).slice(0, 10)}.jsonl`);
  await appendFile(file, snaps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  return file;
}
