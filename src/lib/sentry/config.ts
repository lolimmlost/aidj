/**
 * Sentry settings shared by the browser init (`src/instrument.client.ts`) and the server init
 * (`instrument.server.mjs`) (#607).
 *
 * No Sentry code runs from here: this file only builds options and filters events, so the tests
 * can check it without a DSN. Both inits do nothing when their DSN is unset.
 *
 * The server init loads this file before the app (`node --import` / `tsx --import`), so it keeps
 * to type-only imports and has no relative or `~/` imports.
 */
import type {
  Breadcrumb,
  BrowserOptions,
  ErrorEvent,
  EventHint,
  NodeOptions,
} from "@sentry/tanstackstart-react";

/**
 * Query-string keys whose values never reach Sentry. The first five come from the issue; `t`, `s`
 * and `p` are the Subsonic token, salt and password on Navidrome stream URLs, `apikey` is Lidarr's.
 */
export const SECRET_QUERY_KEYS = [
  "token",
  "key",
  "api_key",
  "code",
  "password",
  "apikey",
  "access_token",
  "t",
  "s",
  "p",
] as const;

/** Request headers dropped from events. */
const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

export const FILTERED = "[Filtered]";

const SECRET_KEY_SET = new Set<string>(SECRET_QUERY_KEYS);

// `?token=abc`, `&code=xyz`, `#access_token=...` anywhere in a string (URLs, messages).
const SECRET_PARAM_RE = new RegExp(
  `([?&#;])(${SECRET_QUERY_KEYS.join("|")})=([^&#;\\s"'<>]*)`,
  "gi",
);

/** Redacts the values of secret query-string keys anywhere in a string. */
export function scrubString(value: string): string {
  return value.replace(SECRET_PARAM_RE, (_m, sep: string, key: string) => `${sep}${key}=${FILTERED}`);
}

/** Redacts secret query-string values in every string of a value (objects and arrays included). */
export function scrubValue<T>(value: T, depth = 0): T {
  if (typeof value === "string") return scrubString(value) as T;
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = scrubValue(value[i], depth + 1);
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    record[key] = SECRET_KEY_SET.has(key.toLowerCase()) ? FILTERED : scrubValue(record[key], depth + 1);
  }
  return value;
}

type QueryString = string | Record<string, string> | Array<[string, string]>;

function scrubQueryString(query: QueryString): QueryString {
  if (typeof query === "string") {
    // `a=1&token=x` has no leading `?`, so add one for the pattern and take it off again.
    const scrubbed = scrubString(`?${query.replace(/^\?/, "")}`).slice(1);
    return query.startsWith("?") ? `?${scrubbed}` : scrubbed;
  }
  if (Array.isArray(query)) {
    return query.map(([k, v]) => [k, SECRET_KEY_SET.has(k.toLowerCase()) ? FILTERED : v] as [string, string]);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) out[k] = SECRET_KEY_SET.has(k.toLowerCase()) ? FILTERED : v;
  return out;
}

/** Strips cookies, auth headers, bodies, user details and query-string secrets from an event. */
export function scrubEvent<T extends ErrorEvent>(event: T): T {
  const request = event.request;
  if (request) {
    if (request.url) request.url = scrubString(request.url);
    if (request.query_string) request.query_string = scrubQueryString(request.query_string);
    if (request.headers) {
      for (const name of Object.keys(request.headers)) {
        if (SECRET_HEADERS.has(name.toLowerCase())) delete request.headers[name];
        else request.headers[name] = scrubString(request.headers[name]);
      }
    }
    delete request.cookies;
    delete request.data;
    delete request.env;
  }
  const response = event.contexts?.response;
  if (response) {
    delete response.cookies;
    for (const name of Object.keys(response.headers ?? {})) {
      if (SECRET_HEADERS.has(name.toLowerCase())) delete response.headers?.[name];
    }
  }
  if (event.user) {
    delete event.user.email;
    delete event.user.username;
    delete event.user.ip_address;
  }
  if (event.message) event.message = scrubString(event.message);
  if (event.logentry?.message) event.logentry.message = scrubString(event.logentry.message);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrubString(exception.value);
  }
  if (event.transaction) event.transaction = scrubString(event.transaction);
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  if (event.contexts) scrubValue(event.contexts);
  if (event.extra) scrubValue(event.extra);
  if (event.tags) scrubValue(event.tags);
  return event;
}

/** Redacts query-string secrets in a breadcrumb's message and data (fetch, xhr and navigation URLs). */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  if (breadcrumb.message) breadcrumb.message = scrubString(breadcrumb.message);
  if (breadcrumb.data) scrubValue(breadcrumb.data);
  return breadcrumb;
}

// rrweb event types that hold URLs outside the page's DOM: 4 is the page meta (its href), 5 holds
// Replay's own navigation, resource and fetch entries.
const REPLAY_URL_EVENT_TYPES = new Set([4, 5]);

/**
 * Session Replay's `beforeAddRecordingEvent`. Replay records page and request URLs without going
 * through `beforeSend` or `beforeBreadcrumb`, so a query-string secret in a URL would reach the
 * recording. Replay masks the page's text itself.
 */
export function scrubRecordingEvent<R extends { type?: number; data?: unknown }>(event: R): R {
  if (event && REPLAY_URL_EVENT_TYPES.has(event.type ?? -1) && event.data) scrubValue(event.data);
  return event;
}

/** Event processor for replay events, which skip `beforeSend`: scrubs the page URLs a replay visited. */
export function scrubReplayEvent<T extends { type?: string; urls?: unknown }>(event: T): T {
  if (event?.type !== "replay_event") return event;
  if (Array.isArray(event.urls)) scrubValue(event.urls);
  return scrubEvent(event as unknown as ErrorEvent) as unknown as T;
}

/** Redacts query-string secrets in a span's name and attributes (`url.full`, `http.target` and the like). */
export function scrubSpan<T extends { name?: string; attributes?: unknown }>(span: T): T {
  if (typeof span.name === "string") span.name = scrubString(span.name);
  if (span.attributes) scrubValue(span.attributes);
  return span;
}

function statusOf(value: unknown): number | undefined {
  if (typeof Response !== "undefined" && value instanceof Response) return value.status;
  if (value === null || typeof value !== "object") return undefined;
  const record = value as { status?: unknown; statusCode?: unknown };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  return typeof status === "number" ? status : undefined;
}

/**
 * Whether a thrown value is expected control flow rather than an error: TanStack's `redirect()`
 * (a Response) and `notFound()`, any thrown 3xx/4xx Response, or an error that carries a 3xx/4xx
 * status.
 */
export function isExpectedError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const flags = error as { isNotFound?: unknown; isSerializedRedirect?: unknown };
  if (flags.isNotFound === true || flags.isSerializedRedirect === true) return true;
  const status = statusOf(error);
  return status !== undefined && status >= 300 && status < 500;
}

/** Drops expected errors and 4xx responses, scrubs the rest. */
export function beforeSend(event: ErrorEvent, hint: EventHint): ErrorEvent | null {
  if (isExpectedError(hint?.originalException)) return null;
  const responseStatus = (event.contexts?.response as { status_code?: unknown } | undefined)?.status_code;
  if (typeof responseStatus === "number" && responseStatus >= 400 && responseStatus < 500) return null;
  return scrubEvent(event);
}

/**
 * Settings that turn Sentry on. `dsn` unset or blank means Sentry stays off.
 * `mode` is the framework mode (`import.meta.env.MODE` or `NODE_ENV`).
 */
export interface SentrySettings {
  dsn?: string | null;
  mode?: string | null;
  release?: string | null;
}

/**
 * What the SDK may collect (v11 replaced `sendDefaultPii` with this): no user details, cookies,
 * bodies, local variables, DB query data or AI/MCP payloads; only harmless request headers; query
 * strings without the secret keys.
 */
export const DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { allow: ["user-agent", "accept", "content-type"] },
  httpBodies: [],
  urlQueryParams: { deny: [...SECRET_QUERY_KEYS] },
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
} satisfies NodeOptions["dataCollection"] & BrowserOptions["dataCollection"];

/** Options both inits share, or `undefined` when there is no DSN. */
export function baseSentryOptions(settings: SentrySettings) {
  const dsn = settings.dsn?.trim();
  if (!dsn) return undefined;
  const environment = settings.mode === "production" ? "production" : "development";
  const release = settings.release?.trim() || undefined;
  return {
    dsn,
    environment,
    ...(release ? { release } : {}),
    tracesSampleRate: environment === "production" ? 0.1 : 1.0,
    dataCollection: DATA_COLLECTION,
    beforeSend,
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSendSpan: scrubSpan,
  };
}

/** Server options (`instrument.server.mjs`), or `undefined` when `SENTRY_DSN` is unset. */
export function serverSentryOptions(settings: SentrySettings): NodeOptions | undefined {
  return baseSentryOptions(settings);
}

/**
 * Browser options (`src/instrument.client.ts`), or `undefined` when `VITE_SENTRY_DSN` is unset.
 * Replay records only sessions with an error, with its default masking (all text and inputs).
 */
export function clientSentryOptions(settings: SentrySettings): BrowserOptions | undefined {
  const base = baseSentryOptions(settings);
  if (!base) return undefined;
  return {
    ...base,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 1.0,
  };
}

/** Calls `init` only when there are options, i.e. when a DSN is set. */
export function initSentry<O, R>(init: (options: O) => R, options: O | undefined): R | undefined {
  return options ? init(options) : undefined;
}
