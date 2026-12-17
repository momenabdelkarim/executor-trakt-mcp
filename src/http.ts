/**
 * The one place that talks to api.trakt.tv. It sets Trakt's required headers on every request,
 * renders credentials only through the accounts' declared placements, refuses any URL that is
 * not exactly the expected api.trakt.tv path, never follows redirects, reads bodies under a
 * streaming byte cap, maps error statuses to fixed messages built only from allowlisted
 * structured fields (never upstream text), and handles HTTP 429 without ever retrying a
 * mutating request. A 429 reports Trakt's `X-Ratelimit` details and, as far as the response
 * shows, which limiter answered (see `RateLimitSource`). Raw upstream header text never lands in
 * an error message: a non-JSON `X-Ratelimit` value goes, sanitized, only to the structured log
 * line and the error's `rateLimit.raw` field.
 *
 * Errors thrown before any request was handed to `fetch` (a credential that is not connected, a
 * rewritten path, a call already cancelled) are marked: `requestNotSent(error)` is then true, so
 * callers can tell "Trakt certainly applied nothing" from "the request may have reached Trakt".
 */
import { ProviderError } from "apps";
import {
  MAX_ERROR_BODY_BYTES,
  MAX_GET_RETRY_WAIT_SECONDS,
  MAX_RESPONSE_BYTES,
  TRAKT_API_ORIGIN,
  TRAKT_API_VERSION,
  USER_AGENT,
} from "./constants.js";
import { TraktApiError, TraktRateLimitedError, type RateLimitDetails, type RateLimitSource } from "./errors.js";
import type { TraktPath } from "./validation.js";

/** An account whose credential placements render as request headers. */
export interface CredentialSource {
  headers(): Record<string, string>;
}

/** The part of a tool context the HTTP client needs. Executor's query and mutation contexts fit it. */
export interface TraktHttpContext {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly signal: AbortSignal;
  readonly user: {
    readonly accounts: {
      /** OAuth account: renders `authorization: Bearer <sealed handle>`. */
      readonly trakt: CredentialSource;
      /** Client ID account: renders `trakt-api-key: <sealed handle>`. */
      readonly traktApiKey: CredentialSource;
    };
  };
}

export type QueryValue = string | number | boolean | undefined;

export interface TraktRequest {
  readonly method: "GET" | "POST" | "DELETE";
  readonly target: TraktPath;
  readonly query?: Readonly<Record<string, QueryValue>>;
  readonly body?: unknown;
  /**
   * What HTTP 401 means for this request, when it is not an expired sign-in. Deleting another
   * user's comment answers 401, which must not be reported as "reconnect your account".
   */
  readonly unauthorizedMeaning?: string;
}

/** Trakt's `X-Pagination-*` headers. */
export interface Pagination {
  readonly page: number;
  readonly limit: number;
  readonly pageCount?: number;
  readonly itemCount?: number;
}

export interface TraktResponse {
  readonly status: number;
  readonly data: unknown;
  readonly pagination?: Pagination;
}

const notSent = new WeakSet<object>();

/** Whether this error was thrown before the request was handed to `fetch`, so Trakt never saw it. */
export function requestNotSent(error: unknown): boolean {
  return typeof error === "object" && error !== null && notSent.has(error);
}

/** Run pre-send work; anything it throws is marked as not sent (non-objects are wrapped). */
function beforeSend<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    const marked = typeof error === "object" && error !== null ? error : new Error(String(error));
    notSent.add(marked);
    throw marked;
  }
}

/** The URL and fetch options for a request; throws (marked not sent) when it cannot be sent. */
function prepareRequest(context: TraktHttpContext, request: TraktRequest): { url: string; init: RequestInit } {
  return beforeSend(() => {
    context.signal.throwIfAborted();
    const url = buildUrl(request.target, request.query);
    const init: RequestInit = {
      method: request.method,
      headers: traktHeaders(context),
      signal: context.signal,
      // Never follow a redirect: credentials must not be replayed to any other URL.
      redirect: "manual",
    };
    if (request.body !== undefined) init.body = JSON.stringify(request.body);
    return { url, init };
  });
}

/**
 * Check, without sending anything, that this request could be sent now: the call is not
 * cancelled, both accounts render their credentials, and the path stays on api.trakt.tv. Throws
 * the same (not-sent) error `traktRequest` would.
 */
export function assertSendable(context: TraktHttpContext, request: TraktRequest): void {
  prepareRequest(context, request);
}

/**
 * Trakt's required headers plus the two credential placements. Only the `trakt-api-key` and
 * `authorization` values the accounts render are used, so a handle can never land elsewhere.
 */
export function traktHeaders(context: TraktHttpContext): Record<string, string> {
  const apiKey = context.user.accounts.traktApiKey.headers()["trakt-api-key"];
  const authorization = context.user.accounts.trakt.headers()["authorization"];
  if (apiKey === undefined || apiKey === "") {
    throw new Error("The Trakt API key (client ID) account is not connected. Connect it on the app's Accounts tab.");
  }
  if (authorization === undefined || authorization === "") {
    throw new Error("The Trakt OAuth account is not connected. Connect it on the app's Accounts tab.");
  }
  return {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": USER_AGENT,
    "trakt-api-version": TRAKT_API_VERSION,
    "trakt-api-key": apiKey,
    authorization,
  };
}

/** Build the request URL and refuse anything that did not stay on api.trakt.tv at that exact path. */
export function buildUrl(target: TraktPath, query: Readonly<Record<string, QueryValue>> = {}): string {
  if (!target.path.startsWith("/")) throw new Error("Trakt paths must start with '/'.");
  const url = new URL(target.path, TRAKT_API_ORIGIN);
  if (url.origin !== TRAKT_API_ORIGIN || url.pathname !== target.path) {
    throw new Error("Refusing a Trakt request whose path would be rewritten.");
  }
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

const parseCount = (value: string | null): number | undefined => {
  if (value === null || !/^[0-9]{1,15}$/.test(value)) return undefined;
  return Number(value);
};

/** Read `X-Pagination-*`. Returns undefined when the endpoint did not paginate. */
export function readPagination(headers: Headers): Pagination | undefined {
  const page = parseCount(headers.get("x-pagination-page"));
  const limit = parseCount(headers.get("x-pagination-limit"));
  if (page === undefined || limit === undefined) return undefined;
  const pageCount = parseCount(headers.get("x-pagination-page-count"));
  const itemCount = parseCount(headers.get("x-pagination-item-count"));
  return {
    page,
    limit,
    ...(pageCount === undefined ? {} : { pageCount }),
    ...(itemCount === undefined ? {} : { itemCount }),
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = MONTHS.join("|");
const DAY = "Mon|Tue|Wed|Thu|Fri|Sat|Sun";
const TIME = "([0-9]{2}):([0-9]{2}):([0-9]{2})";
/** IMF-fixdate (RFC 7231 preferred): `Sun, 06 Nov 1994 08:49:37 GMT`. */
const IMF_FIXDATE = new RegExp(`^(?:${DAY}), ([0-9]{2}) (${MONTH}) ([0-9]{4}) ${TIME} GMT$`);
/** Obsolete RFC 850: `Sunday, 06-Nov-94 08:49:37 GMT`. */
const RFC_850 = new RegExp(`^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([0-9]{2})-(${MONTH})-([0-9]{2}) ${TIME} GMT$`);
/** Obsolete asctime: `Sun Nov  6 08:49:37 1994` (always GMT). */
const ASCTIME = new RegExp(`^(?:${DAY}) (${MONTH}) ( [0-9]|[0-9]{2}) ${TIME} ([0-9]{4})$`);

/** Epoch ms for a valid calendar date and time in GMT, or undefined. */
function utc(year: number, month: string, day: number, hour: number, minute: number, second: number): number | undefined {
  const monthIndex = MONTHS.indexOf(month);
  if (monthIndex < 0 || hour > 23 || minute > 59 || second > 60) return undefined;
  const when = Date.UTC(year, monthIndex, day, hour, minute, Math.min(second, 59));
  const date = new Date(when);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== monthIndex || date.getUTCDate() !== day) return undefined;
  return when;
}

/** An HTTP-date in any of the three formats RFC 7231 §7.1.1.1 requires recipients to accept. */
export function parseHttpDate(value: string, now: number = Date.now()): number | undefined {
  let match = IMF_FIXDATE.exec(value);
  if (match !== null) {
    const [, day, month, year, h, m, s] = match;
    return utc(Number(year), month!, Number(day), Number(h), Number(m), Number(s));
  }
  match = RFC_850.exec(value);
  if (match !== null) {
    const [, day, month, yy, h, m, s] = match;
    // A two-digit year more than 50 years in the future means the most recent past such year.
    const currentYear = new Date(now).getUTCFullYear();
    let year = Math.floor(currentYear / 100) * 100 + Number(yy);
    if (year > currentYear + 50) year -= 100;
    return utc(year, month!, Number(day), Number(h), Number(m), Number(s));
  }
  match = ASCTIME.exec(value);
  if (match !== null) {
    const [, month, day, h, m, s, year] = match;
    return utc(Number(year), month!, Number(day!.trim()), Number(h), Number(m), Number(s));
  }
  return undefined;
}

/**
 * `Retry-After` as seconds: non-negative integer delta-seconds, or an HTTP-date (IMF-fixdate,
 * RFC 850 or asctime). Anything else (`-5`, `1.5`, `soon 1`) is ignored rather than read as 0.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^[0-9]{1,6}$/.test(trimmed)) return Number(trimmed);
  const when = parseHttpDate(trimmed, now);
  if (when === undefined) return undefined;
  return Math.max(0, Math.ceil((when - now) / 1000));
}

const BUCKET_NAME = /^[A-Z_]{1,64}$/;

/** Printable ASCII only, capped: header text is upstream-controlled and lands in messages. */
export function sanitizeHeaderText(value: string, maxLength = 200): string {
  const printable = value.replace(/[^\x20-\x7E]/g, "").trim();
  return printable.length <= maxLength ? printable : `${printable.slice(0, maxLength - 1)}…`;
}

const nonNegativeInteger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Trakt's `X-Ratelimit` header. Well-formed JSON yields its fields (each kept only when it has
 * the documented shape); anything else yields `raw`, the sanitized header text. Absent: undefined.
 */
export function parseRateLimitHeader(value: string | null): RateLimitDetails | undefined {
  if (value === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { raw: sanitizeHeaderText(value) };
  }
  const record = parsed as Record<string, unknown>;
  const details: { -readonly [K in keyof RateLimitDetails]: RateLimitDetails[K] } = {};
  if (typeof record.name === "string" && BUCKET_NAME.test(record.name)) details.name = record.name;
  const period = nonNegativeInteger(record.period);
  if (period !== undefined) details.period = period;
  const limit = nonNegativeInteger(record.limit);
  if (limit !== undefined) details.limit = limit;
  const remaining = nonNegativeInteger(record.remaining);
  if (remaining !== undefined) details.remaining = remaining;
  if (typeof record.until === "string" && record.until.length <= 40 && Number.isFinite(Date.parse(record.until))) {
    details.until = new Date(record.until).toISOString();
  }
  if (Object.keys(details).length === 0) details.raw = sanitizeHeaderText(value);
  return details;
}

/** The bucket name from Trakt's `X-Ratelimit` JSON header, when well formed. */
export function parseRateLimitBucket(value: string | null): string | undefined {
  return parseRateLimitHeader(value)?.name;
}

/**
 * Which limiter answered a 429 (see `RateLimitSource`): a named Trakt bucket in `X-Ratelimit`
 * first, then a confirmed edge body, then "unknown" when there is neither.
 */
export function rateLimitSource(details: RateLimitDetails | undefined, edgeBody = false): RateLimitSource {
  if (details?.name?.startsWith("AUTHED_") === true) return "user";
  if (details?.name?.startsWith("UNAUTHED_") === true) return "application";
  if (edgeBody) return "edge";
  if (details === undefined) return "unknown";
  return "trakt_other";
}

const SOURCE_TEXT: Readonly<Record<RateLimitSource, string>> = {
  user: "Trakt's per-user limit for your signed-in account",
  application: "Trakt's unauthenticated limit, counted per client ID and public IP (on Executor Cloud that IP may be shared with other tenants)",
  trakt_other: "a Trakt API limit",
  edge:
    "an edge (Cloudflare) limit in front of Trakt's API, which counts by IP (on Executor Cloud, a shared egress IP), not your account's Trakt quota",
  unknown:
    "no X-Ratelimit header, so the limiter is not identified; this is likely an edge or shared-IP limit in front of Trakt's API (or the header was stripped on the way), so it is not necessarily your account's Trakt quota",
};

/** One readable clause from the parsed header and the classification. */
function describeRateLimit(details: RateLimitDetails | undefined, source: RateLimitSource): string {
  const parts: string[] = [];
  if (details?.name !== undefined) parts.push(details.name);
  if (details?.remaining !== undefined && details.limit !== undefined) {
    parts.push(`${details.remaining} of ${details.limit} left${details.period === undefined ? "" : ` per ${details.period} s`}`);
  } else if (details?.limit !== undefined) {
    parts.push(`limit ${details.limit}${details.period === undefined ? "" : ` per ${details.period} s`}`);
  }
  if (details?.until !== undefined) parts.push(`resets ${details.until}`);
  // The raw header text is upstream-controlled: it goes to the structured log, never the message.
  if (details?.raw !== undefined) parts.push("X-Ratelimit header not in Trakt's documented JSON form");
  parts.push(SOURCE_TEXT[source]);
  return parts.join(", ");
}

/** A Cloudflare rate-limit page (error 1015) or any HTML body: the edge answered, not the API. */
async function looksLikeEdgeBody(response: Response): Promise<boolean> {
  const type = response.headers.get("content-type") ?? "";
  let text = "";
  try {
    text = await readBodyCapped(response, MAX_ERROR_BODY_BYTES);
  } catch {
    return /text\/html/i.test(type);
  }
  return /text\/html/i.test(type) || /error code:?\s*1015/i.test(text) || /<html/i.test(text);
}

const sleep = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });

const discard = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // The body is not needed; a failure to cancel it changes nothing.
  }
};

/** The body was larger than the cap; reading stopped there. */
class BodyTooLargeError extends Error {
  override name = "BodyTooLargeError";
}

/**
 * Read a response body as UTF-8 text, stopping (and cancelling the stream) as soon as more than
 * `maxBytes` arrive, so an oversized body is never buffered whole. A declared `Content-Length`
 * above the cap is refused before reading anything.
 */
export async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^[0-9]{1,15}$/.test(declared.trim()) && Number(declared) > maxBytes) {
    await discard(response);
    throw new BodyTooLargeError(`body exceeds ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Already failed or closed; nothing more is read either way.
        }
        throw new BodyTooLargeError(`body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(bytes);
}

const readErrorBody = async (response: Response): Promise<unknown> => {
  try {
    const text = await readBodyCapped(response, MAX_ERROR_BODY_BYTES);
    if (text.trim() === "") return undefined;
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/**
 * Error codes Trakt (and its OAuth layer) is documented to return in an `error` field. Only an
 * exact match is ever repeated to the agent; any other upstream text is dropped, because error
 * bodies can echo credentials or carry text an attacker controls.
 */
const ALLOWLISTED_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "invalid_token",
  "invalid_scope",
  "unauthorized_client",
  "unsupported_grant_type",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
  "not_found",
  "validation_failed",
  "rate_limit_exceeded",
  "vip_only",
  "account_limit_exceeded",
  "locked_account",
  "deactivated_account",
]);

/** The allowlisted Trakt error code in an error body, if there is one. */
export function allowlistedErrorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const code = (body as { error?: unknown }).error;
  return typeof code === "string" && ALLOWLISTED_ERROR_CODES.has(code) ? code : undefined;
}

const STATUS_MESSAGES: Readonly<Record<number, string>> = {
  400: "Trakt rejected the request as malformed (HTTP 400). Check the input.",
  403: "Trakt refused the API key (HTTP 403). The 'Trakt API key' account must hold the Client ID of the same Trakt app whose OAuth client signed in.",
  404: "Trakt found nothing at that ID, slug or list (HTTP 404).",
  405: "Trakt does not allow this method here (HTTP 405).",
  409: "Trakt reported a conflict (HTTP 409).",
  412: "Trakt rejected the request headers (HTTP 412).",
  420: "The Trakt account limit for this action was exceeded (HTTP 420). Trakt VIP raises most limits.",
  422: "Trakt could not process the request (HTTP 422). Check the IDs and values sent.",
  423: "The Trakt account is locked (HTTP 423). Contact Trakt support.",
  426: "This action requires Trakt VIP (HTTP 426).",
};

/** A generic category for a status without a specific message. */
const statusCategory = (status: number): string =>
  status >= 400 && status < 500 ? "client error" : status >= 300 && status < 400 ? "redirect" : "unexpected status";

/**
 * Map a failed response to a thrown error. The message is built only from the status code, a
 * fixed per-status text, the route template, and allowlisted structured fields: an `error`
 * code from `ALLOWLISTED_ERROR_CODES`, a well-formed 409 `expires_at`, and `Retry-After`.
 * Free text from the body (`error_description`, `message`, …) is never included.
 */
async function statusError(response: Response, request: TraktRequest): Promise<Error> {
  const { status } = response;
  if (status === 401) {
    await discard(response);
    if (request.unauthorizedMeaning !== undefined) {
      return new TraktApiError(
        `Trakt refused this (HTTP 401): ${request.unauthorizedMeaning} (${request.method} ${request.target.route})`,
        status,
        request.method,
        request.target.route,
      );
    }
    return new ProviderError({ reason: "unauthorized", status });
  }
  if (status >= 500) {
    await discard(response);
    return new ProviderError({ reason: "unavailable", status });
  }
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
  const body = await readErrorBody(response);
  let message = STATUS_MESSAGES[status] ?? `Trakt answered HTTP ${status} (${statusCategory(status)}).`;
  if (status === 409 && typeof body === "object" && body !== null) {
    const expiresAt = (body as { expires_at?: unknown }).expires_at;
    if (typeof expiresAt === "string" && expiresAt.length <= 40 && Number.isFinite(Date.parse(expiresAt))) {
      message += ` A check-in is already in progress until ${new Date(expiresAt).toISOString()}.`;
    }
  }
  const code = allowlistedErrorCode(body);
  if (code !== undefined) message += ` Trakt error code: ${code}.`;
  if (retryAfter !== undefined) message += ` Retry after ${retryAfter} s.`;
  return new TraktApiError(`${message} (${request.method} ${request.target.route})`, status, request.method, request.target.route, code);
}

async function readJson(response: Response, request: TraktRequest): Promise<unknown> {
  if (response.status === 204) {
    await discard(response);
    return null;
  }
  let text: string;
  try {
    text = await readBodyCapped(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (!(error instanceof BodyTooLargeError)) throw error;
    throw new TraktApiError(
      `Trakt's response was too large to process (${request.method} ${request.target.route}). Ask for a smaller page.`,
      response.status,
      request.method,
      request.target.route,
    );
  }
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TraktApiError(
      `Trakt returned a response that is not JSON (${request.method} ${request.target.route}).`,
      response.status,
      request.method,
      request.target.route,
    );
  }
}

/** A redirect, followed or not: `redirect: "manual"` yields a 3xx or an opaque redirect. */
export const isRedirect = (response: Response): boolean =>
  response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

/**
 * Send one request to Trakt. A GET that gets HTTP 429 with a short Retry-After is retried once;
 * every other 429, and every 429 on POST or DELETE, throws `TraktRateLimitedError`.
 */
export async function traktRequest(context: TraktHttpContext, request: TraktRequest): Promise<TraktResponse> {
  const { url, init } = prepareRequest(context, request);

  for (let attempt = 0; ; attempt += 1) {
    const response = await context.fetch(url, init);
    if (isRedirect(response)) {
      await discard(response);
      throw new TraktApiError(
        `Trakt answered with an unexpected redirect (HTTP ${response.status}); it was not followed. (${request.method} ${request.target.route})`,
        response.status,
        request.method,
        request.target.route,
      );
    }
    if (response.status === 429) {
      const retryAfterHeader = response.headers.get("retry-after");
      const details = parseRateLimitHeader(response.headers.get("x-ratelimit"));
      const untilWait =
        details?.until === undefined ? undefined : Math.max(0, Math.ceil((Date.parse(details.until) - Date.now()) / 1_000));
      const retryAfter = parseRetryAfter(retryAfterHeader) ?? untilWait;
      if (
        request.method === "GET" &&
        attempt === 0 &&
        retryAfter !== undefined &&
        retryAfter <= MAX_GET_RETRY_WAIT_SECONDS
      ) {
        await discard(response);
        await sleep(retryAfter * 1_000, context.signal);
        continue;
      }
      const edgeBody = await looksLikeEdgeBody(response);
      const source = rateLimitSource(details, edgeBody);
      const wait = retryAfter === undefined ? "Wait before trying again" : `Retry after ${retryAfter} s`;
      const writeNote =
        request.method === "GET"
          ? ""
          : " The request was not applied by Trakt and was not retried automatically; Trakt allows about one write per second.";
      const edgeNote = edgeBody ? " The body was an edge (Cloudflare) rate-limit page." : "";
      const error = new TraktRateLimitedError(
        `Trakt rate limit reached (HTTP 429: ${describeRateLimit(details, source)}). ${wait}.${edgeNote}${writeNote} (${request.method} ${request.target.route})`,
        request.method,
        request.target.route,
        retryAfter,
        details?.name,
        details,
        source,
        retryAfterHeader === null ? undefined : sanitizeHeaderText(retryAfterHeader, 64),
        edgeBody,
      );
      // One structured line for Executor's logs: no credentials, no URL query, no body text.
      console.warn(
        JSON.stringify({
          event: "trakt_rate_limited",
          method: request.method,
          route: request.target.route,
          source,
          retryAfterSeconds: retryAfter ?? null,
          retryAfterHeader: error.retryAfterRaw ?? null,
          rateLimit: details ?? null,
          edgeBody,
        }),
      );
      throw error;
    }
    if (!response.ok) throw await statusError(response, request);
    const data = await readJson(response, request);
    const pagination = readPagination(response.headers);
    return pagination === undefined ? { status: response.status, data } : { status: response.status, data, pagination };
  }
}
