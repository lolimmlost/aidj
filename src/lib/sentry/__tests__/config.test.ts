import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Breadcrumb, ErrorEvent, EventHint } from '@sentry/tanstackstart-react';
import {
  FILTERED,
  SECRET_QUERY_KEYS,
  beforeSend,
  clientSentryOptions,
  initSentry,
  isExpectedError,
  scrubBreadcrumb,
  scrubRecordingEvent,
  scrubReplayEvent,
  scrubSpan,
  scrubString,
  serverSentryOptions,
} from '../config';

const DSN = 'https://examplePublicKey@o0.ingest.sentry.io/0'; // not a real project

describe('Sentry init without a DSN', () => {
  it.each([undefined, null, '', '   '])('does not call init when the DSN is %j', (dsn) => {
    const init = vi.fn();
    expect(initSentry(init, serverSentryOptions({ dsn, mode: 'production' }))).toBeUndefined();
    expect(initSentry(init, clientSentryOptions({ dsn, mode: 'production' }))).toBeUndefined();
    expect(init).not.toHaveBeenCalled();
  });

  it('calls init once with the options when a DSN is set', () => {
    const init = vi.fn(() => 'client');
    const options = serverSentryOptions({ dsn: DSN, mode: 'production' });
    expect(initSentry(init, options)).toBe('client');
    expect(init).toHaveBeenCalledExactlyOnceWith(options);
  });
});

describe('the browser instrument file', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('@sentry/tanstackstart-react');
    vi.resetModules();
  });

  it('does not start Sentry when VITE_SENTRY_DSN is unset', async () => {
    vi.stubEnv('VITE_SENTRY_DSN', '');
    const init = vi.fn();
    const replayIntegration = vi.fn(() => ({}));
    vi.doMock('@sentry/tanstackstart-react', () => ({ init, replayIntegration }));
    vi.resetModules();
    await import('../../../instrument.client');
    expect(init).not.toHaveBeenCalled();
    expect(replayIntegration).not.toHaveBeenCalled();
  });

  it('starts Sentry without Session Replay when VITE_SENTRY_DSN is set', async () => {
    vi.stubEnv('VITE_SENTRY_DSN', DSN);
    const init = vi.fn();
    const replayIntegration = vi.fn(() => ({}));
    vi.doMock('@sentry/tanstackstart-react', () => ({ init, replayIntegration }));
    vi.resetModules();
    await import('../../../instrument.client');
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0]?.[0]).not.toHaveProperty('integrations');
    expect(replayIntegration).not.toHaveBeenCalled();
  });
});

describe('Sentry options', () => {
  it('samples 10% of traces in production and all in development', () => {
    expect(serverSentryOptions({ dsn: DSN, mode: 'production' })).toMatchObject({
      environment: 'production',
      tracesSampleRate: 0.1,
    });
    expect(serverSentryOptions({ dsn: DSN, mode: 'development' })).toMatchObject({
      environment: 'development',
      tracesSampleRate: 1.0,
    });
  });

  it('sets the release only when there is a commit', () => {
    expect(serverSentryOptions({ dsn: DSN, release: 'abc123' })?.release).toBe('abc123');
    expect(serverSentryOptions({ dsn: DSN, release: '' })).not.toHaveProperty('release');
    expect(serverSentryOptions({ dsn: DSN })).not.toHaveProperty('release');
  });

  it('records no Session Replay, and collects no user details or bodies', () => {
    const options = clientSentryOptions({ dsn: DSN, mode: 'production' });
    expect(options).not.toHaveProperty('replaysSessionSampleRate');
    expect(options).not.toHaveProperty('replaysOnErrorSampleRate');
    expect(options).not.toHaveProperty('integrations');
    expect(options?.dataCollection).toMatchObject({ userInfo: false, cookies: false, httpBodies: [] });
  });
});

describe('scrubString', () => {
  it.each(['token', 'key', 'api_key', 'code', 'password'])('redacts %s in a query string', (key) => {
    expect(scrubString(`https://aidj.example/api/x?${key}=s3cret&page=2`)).toBe(
      `https://aidj.example/api/x?${key}=${FILTERED}&page=2`,
    );
    expect(scrubString(`/api/x?page=2&${key.toUpperCase()}=s3cret`)).toBe(
      `/api/x?page=2&${key.toUpperCase()}=${FILTERED}`,
    );
  });

  it('redacts the Subsonic token, salt and password on stream URLs', () => {
    expect(scrubString('/rest/stream?u=me&t=abc&s=def&p=enc:xyz&id=1')).toBe(
      `/rest/stream?u=me&t=${FILTERED}&s=${FILTERED}&p=${FILTERED}&id=1`,
    );
  });

  it('leaves other keys alone, including ones that only contain a secret word', () => {
    const url = '/api/search?q=token&monkey=1&passwords_page=2';
    expect(scrubString(url)).toBe(url);
  });

  it('covers every listed key', () => {
    for (const key of SECRET_QUERY_KEYS) expect(scrubString(`?${key}=v`)).toBe(`?${key}=${FILTERED}`);
  });
});

describe('beforeSend', () => {
  const event = (): ErrorEvent => ({
    type: undefined,
    message: 'failed GET /api/x?token=abc',
    request: {
      url: 'https://aidj.example/api/x?token=abc&page=2',
      query_string: 'token=abc&page=2',
      headers: { Cookie: 'session=1', Authorization: 'Bearer x', 'User-Agent': 'test' },
      cookies: { session: '1' },
      data: { password: 'hunter2' },
    },
    user: { id: 'u1', email: 'me@example.com', ip_address: '1.2.3.4' },
    breadcrumbs: [{ category: 'fetch', data: { url: '/api/y?api_key=k' } }],
  });
  const hint = (originalException: unknown): EventHint => ({ originalException });

  it('scrubs secrets, cookies, auth headers, bodies and user details', () => {
    const out = beforeSend(event(), hint(new Error('boom')));
    expect(out?.message).toBe(`failed GET /api/x?token=${FILTERED}`);
    expect(out?.request?.url).toBe(`https://aidj.example/api/x?token=${FILTERED}&page=2`);
    expect(out?.request?.query_string).toBe(`token=${FILTERED}&page=2`);
    expect(out?.request?.headers).toEqual({ 'User-Agent': 'test' });
    expect(out?.request).not.toHaveProperty('cookies');
    expect(out?.request).not.toHaveProperty('data');
    expect(out?.user).toEqual({ id: 'u1' });
    expect(out?.breadcrumbs?.[0]?.data?.url).toBe(`/api/y?api_key=${FILTERED}`);
  });

  it('redacts secret keys in an object query string', () => {
    const e = event();
    e.request!.query_string = { code: 'oauth', page: '2' };
    expect(beforeSend(e, hint(new Error('boom')))?.request?.query_string).toEqual({ code: FILTERED, page: '2' });
  });

  it('drops redirects, notFound() and 4xx, keeps server errors', () => {
    const redirect = Object.assign(new Response(null, { status: 307 }), { options: { to: '/login' } });
    expect(beforeSend(event(), hint(redirect))).toBeNull();
    expect(beforeSend(event(), hint({ isNotFound: true }))).toBeNull();
    expect(beforeSend(event(), hint(new Response('nope', { status: 404 })))).toBeNull();
    expect(beforeSend(event(), hint(Object.assign(new Error('forbidden'), { status: 403 })))).toBeNull();
    expect(beforeSend({ ...event(), contexts: { response: { status_code: 401 } } }, hint(undefined))).toBeNull();

    expect(beforeSend(event(), hint(new Error('boom')))).not.toBeNull();
    expect(beforeSend(event(), hint(new Response('down', { status: 502 })))).not.toBeNull();
  });
});

describe('isExpectedError', () => {
  it('is false for ordinary errors and non-objects', () => {
    expect(isExpectedError(new Error('x'))).toBe(false);
    expect(isExpectedError('x')).toBe(false);
    expect(isExpectedError(null)).toBe(false);
    expect(isExpectedError(Object.assign(new Error('x'), { status: 500 }))).toBe(false);
  });
});

describe('breadcrumbs and spans', () => {
  it('scrubs navigation and fetch breadcrumbs', () => {
    const crumb: Breadcrumb = { category: 'navigation', data: { from: '/a', to: '/login?code=abc' } };
    expect(scrubBreadcrumb(crumb).data).toEqual({ from: '/a', to: `/login?code=${FILTERED}` });
  });

  it('scrubs span names and URL attributes', () => {
    const span = scrubSpan({ name: 'GET /x?token=a', attributes: { 'url.full': 'https://h/x?password=b' } });
    expect(span).toEqual({ name: `GET /x?token=${FILTERED}`, attributes: { 'url.full': `https://h/x?password=${FILTERED}` } });
  });
});

describe('Session Replay scrubbing', () => {
  it("scrubs URLs in Replay's own navigation and meta entries", () => {
    const nav = scrubRecordingEvent({
      type: 5,
      data: { tag: 'performanceSpan', payload: { description: '/share?token=t1', data: { previous: '/cb?code=c1' } } },
    });
    expect(nav.data).toEqual({
      tag: 'performanceSpan',
      payload: { description: `/share?token=${FILTERED}`, data: { previous: `/cb?code=${FILTERED}` } },
    });
    const meta = scrubRecordingEvent({ type: 4, data: { href: 'https://a.test/x?token=t1', width: 1 } });
    expect(meta.data).toEqual({ href: `https://a.test/x?token=${FILTERED}`, width: 1 });
  });

  it("leaves DOM snapshots to Replay's own masking", () => {
    const snapshot = { type: 2, data: { node: { textContent: '/x?token=t1' } } };
    expect(scrubRecordingEvent(snapshot)).toBe(snapshot);
    expect(snapshot.data.node.textContent).toBe('/x?token=t1');
  });

  it("scrubs a replay event's page URLs and ignores other events", () => {
    const replay = scrubReplayEvent({ type: 'replay_event', urls: ['https://a.test/x?token=t1', '/ok'] });
    expect(replay.urls).toEqual([`https://a.test/x?token=${FILTERED}`, '/ok']);
    const error: { type?: string; message: string } = { message: '/x?token=t1' };
    expect(scrubReplayEvent(error)).toBe(error);
    expect(error.message).toBe('/x?token=t1');
  });
});
