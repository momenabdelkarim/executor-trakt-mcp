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
  ) {
    super(message, 429, method, route);
  }
}
