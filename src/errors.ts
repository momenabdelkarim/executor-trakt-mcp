/**
 * Error types the tools throw. Messages are written for the agent, never include credentials,
 * and never echo raw tool input or raw response bodies.
 */

/** The tool input failed validation before any request was sent to Trakt. */
export class TraktInputError extends Error {
  override name = "TraktInputError";
}

/** Trakt answered with a non-success status that is not an auth or availability failure. */
export class TraktApiError extends Error {
  override name = "TraktApiError";

  constructor(
    message: string,
    /** HTTP status Trakt returned. */
    readonly status: number,
    /** HTTP method of the failed request. */
    readonly method: string,
    /** Route template of the failed request, such as `/movies/{}/ratings`. */
    readonly route: string,
    /** Trakt's `error` code, only when it is one of the allowlisted codes. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/**
 * What Trakt's `X-Ratelimit` header said, when it was present. Trakt sends JSON such as
 * `{"name":"AUTHED_API_GET_LIMIT","period":300,"limit":500,"remaining":0,"until":"…"}`; when the
 * value is not that JSON, `raw` holds the header text (printable ASCII only, capped).
 */
export interface RateLimitDetails {
  readonly name?: string;
  readonly period?: number;
  readonly limit?: number;
  readonly remaining?: number;
  readonly until?: string;
  readonly raw?: string;
}

/**
 * Which limiter answered 429, as far as the response shows. Trakt marks `X-Ratelimit` as optional,
 * and a limiter in front of the API may omit `Retry-After` too, so only a named bucket or an edge
 * body identifies the limiter:
 * - `user`: Trakt's per-user bucket for the signed-in account (`AUTHED_*`).
 * - `application`: Trakt's unauthenticated bucket (`UNAUTHED_*`), counted per client ID and
 *   public IP.
 * - `trakt_other`: an `X-Ratelimit` header with any other or unreadable name.
 * - `edge`: confirmed edge limit: the body was a Cloudflare rate-limit page (error 1015 or HTML)
 *   and no Trakt bucket was named. Cloudflare limits by source IP, which on Executor Cloud is an
 *   egress IP shared with other tenants.
 * - `unknown`: no `X-Ratelimit` header and no edge body. Most likely an edge or shared-IP limiter
 *   (or a stripped header), but not proof that the account's own quota was not the cause.
 */
export type RateLimitSource = "user" | "application" | "trakt_other" | "edge" | "unknown";

/**
 * Trakt answered HTTP 429. The request was not processed by Trakt; mutating requests are never
 * retried automatically, so the caller decides whether and when to try again.
 */
export class TraktRateLimitedError extends TraktApiError {
  override name = "TraktRateLimitedError";

  constructor(
    message: string,
    method: string,
    route: string,
    /** Seconds Trakt asked us to wait, when it said. */
    readonly retryAfterSeconds: number | undefined,
    /** The rate-limit bucket Trakt named, such as `AUTHED_API_POST_LIMIT`, when it said. */
    readonly bucket: string | undefined,
    /** Everything the `X-Ratelimit` header said, when it was present. */
    readonly rateLimit: RateLimitDetails | undefined = undefined,
    /** Which limiter answered, as far as the response shows. */
    readonly source: RateLimitSource = bucket === undefined ? "unknown" : "trakt_other",
    /** The `Retry-After` header as sent (sanitized), when present. */
    readonly retryAfterRaw: string | undefined = undefined,
    /** The 429 body looked like a Cloudflare rate-limit page (error 1015 or HTML): a confirmed edge limit. */
    readonly edgeBody: boolean = false,
  ) {
    super(message, 429, method, route);
  }
}
