/** Helpers shared by the tool modules. */
import { boolean } from "apps";
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_PAGE } from "../constants.js";
import { traktRequest, type QueryValue, type TraktHttpContext } from "../http.js";
import { finish, type FinishOptions, type ToolResult } from "../sanitize.js";
import { integerInRange, type TraktPath } from "../validation.js";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A path made only of fixed text chosen by this app, never by tool input. */
export function fixedPath(path: string): TraktPath {
  if (!/^\/[a-z0-9_/-]+$/.test(path)) throw new Error(`Invalid fixed Trakt path: ${path}`);
  return { path, route: path };
}

/** Validated `page` and `limit` with defaults. */
export function paging(
  input: { readonly page?: number | undefined; readonly limit?: number | undefined },
  maximum: number = MAX_LIMIT,
  fallback: number = DEFAULT_LIMIT,
): { page: number; limit: number } {
  return {
    page: integerInRange(input.page ?? 1, "page", 1, MAX_PAGE),
    limit: integerInRange(input.limit ?? fallback, "limit", 1, maximum),
  };
}

/** `extended=full` when asked for (or by default), otherwise nothing. */
export const extendedFull = (full: boolean | undefined, fallback: boolean): string | undefined =>
  (full ?? fallback) ? "full" : undefined;

/** Optional `full` input flag. */
export const fullSchema = (fallback: boolean) =>
  boolean({
    description: fallback
      ? "Include extended details such as overview, runtime and genres (default true)."
      : "Include extended details such as overview, runtime and genres (default false, keeps results small).",
  }).optional();

/** GET a Trakt path and wrap the response as a bounded tool result with pagination. */
export async function getResult(
  context: TraktHttpContext,
  target: TraktPath,
  query: Readonly<Record<string, QueryValue>> = {},
  options: Omit<FinishOptions, "pagination"> & { readonly transform?: (data: unknown) => unknown } = {},
): Promise<ToolResult> {
  const response = await traktRequest(context, { method: "GET", target, query });
  const data = options.transform === undefined ? response.data : options.transform(response.data);
  return finish(data, { ...options, pagination: response.pagination });
}

/** Paginate an endpoint that returns everything at once, such as `/sync/watched/movies`. */
export function slicePage(data: unknown, page: number, limit: number): {
  readonly items: unknown[];
  readonly pagination: { page: number; limit: number; pageCount: number; itemCount: number };
} {
  const all = Array.isArray(data) ? data : [];
  const start = (page - 1) * limit;
  return {
    items: all.slice(start, start + limit),
    pagination: { page, limit, pageCount: Math.max(1, Math.ceil(all.length / limit)), itemCount: all.length },
  };
}
