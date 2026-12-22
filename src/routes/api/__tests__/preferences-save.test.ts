import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The user's row, as the database would keep it. */
let row: Record<string, unknown> | undefined;
vi.mock('../../../lib/db', () => ({
  db: {
    select: () => {
      const q = { from: () => q, where: () => q, limit: () => Promise.resolve(row ? [structuredClone(row)] : []) };
      return q;
    },
    insert: () => ({ values: (v: Record<string, unknown>) => { row = v; return Promise.resolve(); } }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: () => { row = { ...row, ...v }; return Promise.resolve(); } }) }),
  },
}));
vi.mock('../../../lib/auth/auth', () => ({
  auth: { api: { getSession: () => Promise.resolve({ user: { id: 'u1' } }) } },
}));

import { Route } from '../preferences';

type Sections = Record<string, Record<string, unknown>>;
const { POST } = (Route.options as unknown as { server: { handlers: { POST: (a: { request: Request }) => Promise<Response> } } }).server.handlers;
const save = async (body: Sections) => {
  const res = await POST({ request: new Request('http://localhost/api/preferences', { method: 'POST', body: JSON.stringify(body) }) });
  return { status: res.status, data: ((await res.json()) as { data?: Sections }).data };
};

describe('POST /api/preferences', () => {
  beforeEach(() => { row = undefined; });

  // Every setting the Settings pages change (web and iPhone). One missing from the schema is
  // dropped without an error: the page then jumps back to the old value.
  it.each([
    ['playbackSettings', 'crossfadeDuration', 8],
    ['playbackSettings', 'scrobbleThreshold', 75],
    ['playbackSettings', 'safeMode', true],
    ['playbackSettings', 'volume', 0.3],
    ['recommendationSettings', 'aiDJEnabled', true],
    ['recommendationSettings', 'aiDJDripInterval', 5],
    ['recommendationSettings', 'djMatchingEnabled', false],
    ['recommendationSettings', 'moreLikeThisCount', 10],
    ['recommendationSettings', 'moreLikeThisSpread', 30],
    ['recommendationSettings', 'aiDJSeedQueueEnabled', true],
    ['recommendationSettings', 'aiDJSeedDensity', 5],
    ['recommendationSettings', 'aiDJQueueThreshold', 5],
    ['recommendationSettings', 'aiDJBatchSize', 10],
    ['recommendationSettings', 'aiEnabled', false],
    ['recommendationSettings', 'useFeedbackForPersonalization', false],
    ['recommendationSettings', 'syncFeedbackToNavidrome', false],
  ])('keeps %s.%s', async (section, name, value) => {
    const { status, data } = await save({ [section]: { [name]: value } });
    expect(status).toBe(200);
    expect(data?.[section]?.[name]).toBe(value);
  });

  it("leaves what wasn't sent alone, also what the schema doesn't know", async () => {
    await save({ playbackSettings: { crossfadeDuration: 6 } });
    (row as Sections).recommendationSettings.artistBlocklist = ['someone'];
    const { data } = await save({ recommendationSettings: { aiDJBatchSize: 7 } });
    expect(data?.recommendationSettings).toMatchObject({ aiDJBatchSize: 7, aiDJQueueThreshold: 2, artistBlocklist: ['someone'] });
    expect(data?.playbackSettings.crossfadeDuration).toBe(6);
  });
});
