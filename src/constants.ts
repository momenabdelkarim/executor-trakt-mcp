/** Fixed values shared by the providers, the HTTP client and the tools. */

/** Every Trakt API call goes to this origin. OAuth lives on auth.trakt.tv and is host-managed. */
export const TRAKT_API_ORIGIN = "https://api.trakt.tv";

/** The only host Trakt credentials (OAuth token and client ID) may be sent to. */
export const TRAKT_API_HOST = "api.trakt.tv";

/** Trakt's required API version header value. */
export const TRAKT_API_VERSION = "2";

/** Sent as User-Agent, as Trakt's required-headers guide asks. */
export const USER_AGENT = "executor-trakt-mcp/0.1.0";

/** Default and maximum page sizes. Trakt clamps larger limits itself; we keep responses small. */
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 100;
export const MAX_PAGE = 10_000;

/** Upper bound on items (including nested seasons/episodes) sent in one write request. */
export const MAX_BATCH_ITEMS = 100;

/**
 * Upper bound on plays one `history.add` or `history.remove` call may touch: movies, individual
 * episodes and history IDs together. Whole shows and whole seasons are never accepted there.
 */
export const MAX_HISTORY_ITEMS = 25;

/**
 * A GET that hits HTTP 429 is retried once, only when Trakt's Retry-After is at most this many
 * seconds. POST and DELETE are never retried automatically.
 */
export const MAX_GET_RETRY_WAIT_SECONDS = 2;

/** Upper bound on the serialized size of one whole tool result, in UTF-8 bytes. */
export const MAX_RESULT_BYTES = 120_000;

/** Upper bound on a raw successful response body, in bytes. Reading stops as soon as it is passed. */
export const MAX_RESPONSE_BYTES = 8_000_000;

/** Upper bound on a raw error response body, in bytes. Only allowlisted fields are ever used. */
export const MAX_ERROR_BODY_BYTES = 16_384;
