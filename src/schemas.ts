/**
 * Input schema helpers. The `apps` schema facade has no enum, integer or pattern builders, so
 * these wrap `jsonSchema`, whose validator enforces `enum`, `integer`, `minimum`, `maximum`,
 * `pattern`, `minProperties` and `additionalProperties` on the host before a handler runs. The
 * TypeScript type is asserted to match the JSON Schema, and handlers re-validate in code.
 */
import { jsonSchema, string, type Schema } from "apps";
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_PAGE } from "./constants.js";
import { ID_KEYS_BY_KIND, PATTERNS, type IdKey, type IdKind, type TraktIds } from "./validation.js";

export type JsonSchemaDocument = Readonly<Record<string, unknown>>;

/** Declare a JSON Schema whose decoded value has type `T`. */
const typed = <T>(document: JsonSchemaDocument): Schema<T> => jsonSchema(document) as unknown as Schema<T>;

/** One value from a fixed set of strings. */
export const enumOf = <const T extends readonly [string, ...string[]]>(values: T, description: string): Schema<T[number]> =>
  typed<T[number]>({ type: "string", enum: [...values], description });

/** An integer in `[minimum, maximum]`. */
export const integer = (minimum: number, maximum: number, description: string): Schema<number> =>
  typed<number>({ type: "integer", minimum, maximum, description });

/** A positive safe integer, such as a Trakt history, playback or comment ID. */
export const positiveId = (description: string): Schema<number> =>
  integer(1, Number.MAX_SAFE_INTEGER, description);

/** A movie, show or episode identifier for a URL: Trakt ID, slug or IMDb ID. */
export const mediaIdSchema = (description: string): Schema<string> =>
  typed<string>({ type: "string", minLength: 1, maxLength: 200, pattern: PATTERNS.mediaId, description });

/** A personal list identifier: Trakt list ID or slug. */
export const listIdSchema = typed<string>({
  type: "string",
  minLength: 1,
  maxLength: 200,
  pattern: PATTERNS.listId,
  description: "Trakt list ID (digits) or list slug, from lists.mine or search.",
});

/** `me` or a username slug. */
export const userSlugSchema = typed<string>({
  type: "string",
  minLength: 1,
  maxLength: 100,
  pattern: PATTERNS.userSlug,
  description: 'List owner: "me" (default) or a Trakt username slug.',
});

/** A string matching a regular expression. */
export const patternString = (pattern: string, description: string, maxLength = 200): Schema<string> =>
  typed<string>({ type: "string", minLength: 1, maxLength, pattern, description });

/** A calendar date. */
export const dateSchema = (description: string): Schema<string> =>
  typed<string>({ type: "string", pattern: PATTERNS.date, description });

/** An ISO 8601 date-time with a timezone. */
export const dateTimeSchema = (description: string): Schema<string> =>
  typed<string>({ type: "string", pattern: PATTERNS.dateTime, description });

/** Trakt `watched_at`: date-time, `released` or `unknown`. */
export const watchedAtJson: JsonSchemaDocument = {
  anyOf: [{ type: "string", enum: ["released", "unknown"] }, { type: "string", pattern: PATTERNS.dateTime }],
  description:
    'When it was watched: an ISO 8601 UTC date-time such as 2026-12-17T20:00:00Z, "released" (release date) or "unknown". Omit for now.',
};
export const watchedAtSchema = typed<string>(watchedAtJson);

const positiveIdJson = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;

const ID_PROPERTY_JSON: Readonly<Record<IdKey, (kind: IdKind) => JsonSchemaDocument>> = {
  trakt: () => ({ ...positiveIdJson, description: "Trakt numeric ID." }),
  slug: () => ({ type: "string", maxLength: 200, pattern: PATTERNS.slug, description: "Trakt slug." }),
  imdb: (kind) =>
    kind === "person"
      ? { type: "string", pattern: PATTERNS.imdbPerson, description: "IMDb person ID, such as nm0000206." }
      : kind === "any"
        ? { type: "string", pattern: PATTERNS.imdb, description: "IMDb ID, such as tt0133093." }
        : { type: "string", pattern: PATTERNS.imdbTitle, description: "IMDb title ID, such as tt0133093." },
  tmdb: () => ({ ...positiveIdJson, description: "TMDB numeric ID." }),
  tvdb: () => ({ ...positiveIdJson, description: "TVDB numeric ID." }),
};

const KIND_NOUN: Readonly<Record<IdKind, string>> = {
  movie: "movie",
  show: "show",
  season: "season",
  episode: "episode",
  person: "person",
  any: "item",
};

/**
 * The JSON Schema of an `ids` object for one media type. Only the ID systems Trakt documents for
 * that type are accepted (movies: trakt, slug, imdb, tmdb; shows add tvdb; seasons: trakt, tmdb,
 * tvdb; episodes: trakt, imdb, tmdb, tvdb; people: trakt, slug, imdb, tmdb). At least one is
 * required and nothing else is accepted: titles and years are refused, so no write or removal
 * relies on fuzzy matching.
 */
export function idsJsonFor(kind: IdKind): JsonSchemaDocument {
  const keys = ID_KEYS_BY_KIND[kind];
  return {
    type: "object",
    description: `Explicit IDs for the ${KIND_NOUN[kind]} (at least one): ${keys.join(", ")}. Titles and years are not accepted; use search.query or search.byId first and pass its ids.`,
    properties: Object.fromEntries(keys.map((key) => [key, ID_PROPERTY_JSON[key](kind)])),
    additionalProperties: false,
    minProperties: 1,
  };
}

/** An `ids` input schema for one media type. */
export const idsSchemaFor = (kind: IdKind): Schema<TraktIds> => typed<TraktIds>(idsJsonFor(kind));

/** A JSON Schema array of 1 to `maxItems` elements, declared from raw JSON Schema documents. */
export const boundedArray = <T>(items: JsonSchemaDocument, maxItems: number, description: string): Schema<readonly T[]> =>
  typed<readonly T[]>({ type: "array", items, minItems: 1, maxItems, description });

/** Page number, 1-based. */
export const pageSchema = integer(1, MAX_PAGE, "Page number, starting at 1 (default 1).").optional();

/** Page size. */
export const limitSchema = (maximum: number = MAX_LIMIT, fallback: number = DEFAULT_LIMIT) =>
  integer(1, maximum, `Items per page, 1-${maximum} (default ${fallback}).`).optional();

/** Free-text notes attached to a watchlist or list item (Trakt VIP feature, max 500 characters). */
export const notesSchema = string({
  minLength: 1,
  description: "Optional note for this item, at most 500 characters (requires Trakt VIP).",
}).optional();
