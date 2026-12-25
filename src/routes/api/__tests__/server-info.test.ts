/** Whether there are house speakers: the answer the rest of the app gives, also when they are set up in db/config.json. */
import { expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({ now: { musicAssistantUrl: '', musicAssistantToken: '', musicAssistantSubsonicProvider: '' } }));
vi.mock('@/lib/config/config', () => ({ getConfig: () => config.now }));
vi.mock('@tanstack/react-router', () => ({ createFileRoute: () => (options: unknown) => ({ options }) }));
vi.stubGlobal('__APP_VERSION__', '1.6.1');
vi.stubGlobal('__APP_COMMIT__', 'dev');
import { Route } from '../server-info';

const get = async () => {
  const handlers = (Route as unknown as { options: { server: { handlers: { GET: () => Promise<Response> } } } }).options.server.handlers;
  return (await handlers.GET()).text();
};

it('speakers set up in the settings file count, and nothing of them is told', async () => {
  config.now = { musicAssistantUrl: 'http://ma.local:8095', musicAssistantToken: 'ma-token', musicAssistantSubsonicProvider: 'opensubsonic--abc' };
  const answer = await get();
  expect(JSON.parse(answer).features).toEqual({ speakers: true });
  for (const secret of Object.values(config.now)) expect(answer).not.toContain(secret);
});

it('without the Navidrome connection in Music Assistant they do not work, so they are not offered', async () => {
  config.now = { musicAssistantUrl: 'http://ma.local:8095', musicAssistantToken: 'ma-token', musicAssistantSubsonicProvider: '' };
  expect(JSON.parse(await get()).features).toEqual({ speakers: false });
});
