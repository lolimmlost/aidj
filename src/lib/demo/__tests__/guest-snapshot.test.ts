import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSnapshots, redactRow, writeSnapshots } from '../guest-snapshot';

describe('guest snapshots', () => {
  it('strips credentials, tokens and IP addresses', () => {
    expect(redactRow({ id: 'a', password: 'x', token: 't', access_token: 'y', ip_address: '1.2.3.4', ipAddress: '1', navidrome_password: 'p', user_agent: 'Safari', song_id: 's' }))
      .toEqual({ id: 'a', user_agent: 'Safari', song_id: 's' });
  });

  it('groups rows per guest and keeps guests with no activity', () => {
    const snaps = buildSnapshots(
      [{ id: 'g1', name: 'Guest 1' }, { id: 'g2', name: 'Guest 2' }],
      { listening_history: [{ user_id: 'g1', song_id: 's1' }, { user_id: 'g2', song_id: 's2' }, { user_id: 'g1', song_id: 's3' }], session: [{ user_id: 'g1', token: 'secret', user_agent: 'UA' }] },
      new Date('2026-12-08T01:00:00Z'),
    );
    expect(snaps[0].tables.listening_history).toHaveLength(2);
    expect(snaps[0].tables.session).toEqual([{ user_id: 'g1', user_agent: 'UA' }]);
    expect(Object.keys(snaps[1].tables)).toEqual(['listening_history']);
  });

  it('appends one JSON line per guest to a dated file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'snap-'));
    const snaps = buildSnapshots([{ id: 'g1' }, { id: 'g2' }], {}, new Date('2026-12-08T01:00:00Z'));
    const file = await writeSnapshots(snaps, dir);
    await writeSnapshots(snaps, dir);
    expect(path.basename(file)).toBe('2026-12-08.jsonl');
    expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(4);
  });
});
