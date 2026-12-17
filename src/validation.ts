/**
 * Strict validation for every value that reaches a Trakt URL or request body. Input schemas
 * already constrain values on the host; these checks repeat them in code so a handler never
 * trusts a value it did not verify itself, and so the narrowing is visible to TypeScript.
 */
import { TraktInputError } from "./errors.js";

/** A Trakt numeric ID: a positive integer without leading zeros that fits a safe integer. */
const TRAKT_NUMERIC = /^[1-9][0-9]{0,15}$/;
/** IMDb title IDs (`tt…`). */
const IMDB_TITLE = /^tt[0-9]{5,12}$/;
/** IMDb title or person IDs (`tt…` or `nm…`). */
const IMDB_ANY = /^(?:tt|nm)[0-9]{5,12}$/;
/** A Trakt slug: lowercase letters, digits and single dashes. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A Trakt username slug: lowercase letters, digits, single dashes or underscores. */
const USER_SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * A slug that is not all digits (all-digit values are numeric IDs and must have no leading zero):
 * a letter somewhere in the first part, or at least one dash.
 */
const NON_NUMERIC_SLUG = "[0-9]*[a-z][a-z0-9]*(?:-[a-z0-9]+)*|[0-9]+(?:-[a-z0-9]+)+";

/** JSON Schema patterns mirroring the checks above, published in tool input schemas. */
export const PATTERNS = {
  mediaId: `^(?:[1-9][0-9]{0,15}|tt[0-9]{5,12}|${NON_NUMERIC_SLUG})$`,
  listId: `^(?:[1-9][0-9]{0,15}|${NON_NUMERIC_SLUG})$`,
  slug: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
  userSlug: "^(?:me|[a-z0-9]+(?:[-_][a-z0-9]+)*)$",
  imdb: "^(?:tt|nm)[0-9]{5,12}$",
  imdbTitle: "^tt[0-9]{5,12}$",
  imdbPerson: "^nm[0-9]{5,12}$",
  date: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
  dateTime:
    "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\\.[0-9]{1,6})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})$",
} as const;

/** Reject anything but a positive integer that JavaScript represents exactly. */
export function positiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TraktInputError(`${label} must be a positive safe integer.`);
  }
  return value;
}

/** Reject anything but an integer within `[min, max]`. */
export function integerInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TraktInputError(`${label} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/** Parse a decimal string that must be a positive safe integer (a Trakt/TMDB/TVDB numeric ID). */
export function numericIdString(value: unknown, label: string): string {
  if (typeof value === "number") return String(positiveSafeInteger(value, label));
  if (typeof value !== "string" || !TRAKT_NUMERIC.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new TraktInputError(`${label} must be a positive safe integer.`);
  }
  return value;
}

/**
 * A movie, show or person identifier for a URL path: a Trakt numeric ID, a Trakt slug or an
 * IMDb ID. All-digit values must be positive safe integers, so `0`, `007` and huge numbers fail.
 */
export function mediaId(value: unknown, label = "id"): string {
  if (typeof value === "number") return String(positiveSafeInteger(value, label));
  if (typeof value !== "string") {
    throw new TraktInputError(`${label} must be a Trakt ID, a Trakt slug or an IMDb ID.`);
  }
  if (/^[0-9]+$/.test(value)) return numericIdString(value, label);
  if (IMDB_TITLE.test(value)) return value;
  if (value.length <= 200 && SLUG.test(value)) return value;
  throw new TraktInputError(`${label} must be a Trakt ID, a Trakt slug or an IMDb ID (tt…).`);
}

/** An IMDb title or person ID. */
export function imdbId(value: unknown, label = "id"): string {
  if (typeof value !== "string" || !IMDB_ANY.test(value)) throw new TraktInputError(`${label} must be an IMDb ID such as tt0133093.`);
  return value;
}

/** A personal list identifier: a Trakt numeric list ID or a list slug. */
export function listId(value: unknown, label = "list"): string {
  if (typeof value === "number") return String(positiveSafeInteger(value, label));
  if (typeof value !== "string") throw new TraktInputError(`${label} must be a Trakt list ID or slug.`);
  if (/^[0-9]+$/.test(value)) return numericIdString(value, label);
  if (value.length <= 200 && SLUG.test(value)) return value;
  throw new TraktInputError(`${label} must be a Trakt list ID or slug.`);
}

/** `me` (the connected user) or another user's slug. */
export function userSlug(value: unknown, label = "user"): string {
  if (value === undefined || value === "me") return "me";
  if (typeof value === "string" && value.length <= 100 && USER_SLUG.test(value)) return value;
  throw new TraktInputError(`${label} must be "me" or a Trakt username slug.`);
}

/** A real calendar date written as `YYYY-MM-DD`. */
export function calendarDate(value: unknown, label = "startDate"): string {
  const match = typeof value === "string" ? DATE.exec(value) : null;
  if (match === null) throw new TraktInputError(`${label} must be a date written as YYYY-MM-DD.`);
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (
    date.getUTCFullYear() !== Number(y) ||
    date.getUTCMonth() !== Number(m) - 1 ||
    date.getUTCDate() !== Number(d)
  ) {
    throw new TraktInputError(`${label} must be a real calendar date.`);
  }
  return value as string;
}

/** An ISO 8601 date-time with an explicit offset, such as `2026-12-17T20:00:00Z`. */
export function isoDateTime(value: unknown, label: string): string {
  if (typeof value !== "string" || !DATE_TIME.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TraktInputError(`${label} must be an ISO 8601 date-time with a timezone, such as 2026-12-17T20:00:00Z.`);
  }
  return value;
}

/** Trakt's `watched_at`: an ISO date-time, `released` or `unknown`. */
export function watchedAt(value: unknown, label: string): string {
  if (value === "released" || value === "unknown") return value;
  return isoDateTime(value, label);
}

/** One value from a fixed set. */
export function oneOf<const T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new TraktInputError(`${label} must be one of: ${allowed.join(", ")}.`);
}

/** Free text a user asked to store on Trakt (list names, notes): trimmed, bounded, no control characters. */
export function userText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new TraktInputError(`${label} must be text.`);
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    .trim();
  if (cleaned.length === 0) throw new TraktInputError(`${label} must not be empty.`);
  if (cleaned.length > maxLength) throw new TraktInputError(`${label} must be at most ${maxLength} characters.`);
  return cleaned;
}

/** Explicit identifiers for one item. There is deliberately no title or year: no fuzzy matching. */
export interface TraktIds {
  readonly trakt?: number;
  readonly slug?: string;
  readonly imdb?: string;
  readonly tmdb?: number;
  readonly tvdb?: number;
}

export type IdKey = keyof TraktIds;

/** What an `ids` object identifies. `any` accepts the union, for callers that cannot know. */
export type IdKind = "movie" | "show" | "season" | "episode" | "person" | "any";

/**
 * The ID keys Trakt's API accepts for each media type (Trakt OpenAPI `ids` objects): movies have
 * no TVDB ID, seasons and episodes have no slug, seasons have no IMDb ID, people have no TVDB ID.
 */
export const ID_KEYS_BY_KIND: Readonly<Record<IdKind, readonly IdKey[]>> = {
  movie: ["trakt", "slug", "imdb", "tmdb"],
  show: ["trakt", "slug", "imdb", "tmdb", "tvdb"],
  season: ["trakt", "tmdb", "tvdb"],
  episode: ["trakt", "imdb", "tmdb", "tvdb"],
  person: ["trakt", "slug", "imdb", "tmdb"],
  any: ["trakt", "slug", "imdb", "tmdb", "tvdb"],
};

/** Which IMDb prefix an item of this kind may carry: titles are `tt…`, people `nm…`. */
const IMDB_BY_KIND: Readonly<Record<IdKind, RegExp>> = {
  movie: IMDB_TITLE,
  show: IMDB_TITLE,
  season: IMDB_TITLE,
  episode: IMDB_TITLE,
  person: /^nm[0-9]{5,12}$/,
  any: IMDB_ANY,
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validate an `ids` object. At least one explicit ID is required and any other key, such as
 * `title`, `year` or an ID system this media type does not have, is refused, so writes and
 * removals never rely on Trakt's fuzzy matching.
 */
export function traktIds(value: unknown, label: string, kind: IdKind = "any"): TraktIds {
  const allowed = ID_KEYS_BY_KIND[kind];
  const names = allowed.join(", ");
  if (!isPlainObject(value)) {
    throw new TraktInputError(`${label} must be an object of explicit IDs (${names}).`);
  }
  for (const key of Object.keys(value)) {
    if ((allowed as readonly string[]).includes(key)) continue;
    if ((ID_KEYS_BY_KIND.any as readonly string[]).includes(key)) {
      throw new TraktInputError(`${label}.${key} is not an ID Trakt accepts for a ${kind}; use one of: ${names}.`);
    }
    throw new TraktInputError(
      `${label} accepts only explicit IDs (${names}). Titles and years are not accepted; look the item up with search first.`,
    );
  }
  const ids: { trakt?: number; slug?: string; imdb?: string; tmdb?: number; tvdb?: number } = {};
  if (value.trakt !== undefined) ids.trakt = positiveSafeInteger(value.trakt, `${label}.trakt`);
  if (value.slug !== undefined) {
    if (typeof value.slug !== "string" || value.slug.length > 200 || !SLUG.test(value.slug)) {
      throw new TraktInputError(`${label}.slug must be a Trakt slug.`);
    }
    ids.slug = value.slug;
  }
  if (value.imdb !== undefined) {
    if (typeof value.imdb !== "string" || !IMDB_BY_KIND[kind].test(value.imdb)) {
      throw new TraktInputError(
        kind === "person" ? `${label}.imdb must be an IMDb person ID such as nm0000206.` : `${label}.imdb must be an IMDb ID such as tt0133093.`,
      );
    }
    ids.imdb = value.imdb;
  }
  if (value.tmdb !== undefined) ids.tmdb = positiveSafeInteger(value.tmdb, `${label}.tmdb`);
  if (value.tvdb !== undefined) ids.tvdb = positiveSafeInteger(value.tvdb, `${label}.tvdb`);
  if (Object.keys(ids).length === 0) {
    throw new TraktInputError(`${label} needs at least one explicit ID (${names}).`);
  }
  return ids;
}

/**
 * Project an `ids` object from a Trakt response onto the keys a write of that kind accepts, keeping
 * only values that pass `traktIds`. Trakt also returns keys such as `plex` or `tvrage`, which the
 * write tools refuse; dropping them lets IDs from search and read results be passed straight back.
 */
export function projectIds(value: unknown, kind: IdKind): Record<string, string | number> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, string | number> = {};
  for (const key of ID_KEYS_BY_KIND[kind]) {
    const element = value[key];
    if (element === undefined || element === null) continue;
    try {
      const checked = traktIds({ [key]: element }, "ids", kind);
      const kept = checked[key];
      if (kept !== undefined) out[key] = kept;
    } catch {
      // Not a value a write would accept: leave it out.
    }
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** A path segment value that was checked against a fixed set and may contain commas. */
class TrustedSegment {
  constructor(readonly value: string) {}
}

/** Join values from a fixed set into one comma-separated path segment, such as `movie,show`. */
export function enumSegment<const T extends string>(values: readonly unknown[], allowed: readonly T[], label: string): TrustedSegment {
  if (values.length === 0) throw new TraktInputError(`${label} must name at least one value.`);
  const checked = values.map((value) => oneOf(value, allowed, label));
  return new TrustedSegment([...new Set(checked)].join(","));
}

/** Encode one path segment. Dot segments and empty values are refused outright. */
export function encodeSegment(value: string | number): string {
  const text = String(value);
  if (text === "" || text === "." || text === "..") throw new TraktInputError("A path value is empty or a dot segment.");
  return encodeURIComponent(text);
}

/** A request path, with the route template used in error messages. */
export interface TraktPath {
  readonly path: string;
  readonly route: string;
}

/**
 * Build a Trakt path, URL-encoding every interpolated value: ``traktPath`/movies/${id}/ratings` ``.
 * Values from `enumSegment` are inserted as-is because they were checked against a fixed set.
 */
export function traktPath(strings: TemplateStringsArray, ...values: ReadonlyArray<string | number | TrustedSegment>): TraktPath {
  let path = strings[0] ?? "";
  let route = path;
  values.forEach((value, index) => {
    const tail = strings[index + 1] ?? "";
    path += (value instanceof TrustedSegment ? value.value : encodeSegment(value)) + tail;
    route += "{}" + tail;
  });
  return { path, route };
}

/** Join path pieces built with `traktPath`. */
export function joinPath(...parts: readonly TraktPath[]): TraktPath {
  return {
    path: parts.map((part) => part.path).join(""),
    route: parts.map((part) => part.route).join(""),
  };
}
