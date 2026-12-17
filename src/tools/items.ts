/**
 * Input shapes for items sent to Trakt's write endpoints. Every item is identified by `ids`
 * (explicit IDs only, limited to the ID systems its media type has).
 *
 * History writes are deliberately narrower than Trakt's API: they take individual movies,
 * individual episodes (by the episode's IDs, or by show IDs + season + episode numbers) and, for
 * removals, history play IDs. A show or season without enumerated episodes, which Trakt would
 * expand to every episode, is refused, as are empty `seasons` / `episodes` arrays. One call
 * touches at most `MAX_HISTORY_ITEMS` plays.
 */
import { object } from "apps";
import { MAX_HISTORY_ITEMS } from "../constants.js";
import {
  boundedArray,
  dateTimeSchema,
  idsJsonFor,
  idsSchemaFor,
  integer,
  notesSchema,
  watchedAtJson,
  type JsonSchemaDocument,
} from "../schemas.js";
import type { IdKind, TraktIds } from "../validation.js";

export const idItem = (kind: IdKind) => object({ ids: idsSchemaFor(kind) });
export const notedItem = (kind: IdKind) => object({ ids: idsSchemaFor(kind), notes: notesSchema });

export const ratedItem = (kind: IdKind) =>
  object({
    ids: idsSchemaFor(kind),
    rating: integer(1, 10, "Your rating, 1 (weak) to 10 (totally ninja)."),
    ratedAt: dateTimeSchema("When you rated it, ISO 8601 UTC. Omit for now.").optional(),
  });

export const MEDIA_BUCKETS = ["movies", "shows", "seasons", "episodes"] as const;

/** History writes never take the `seasons` bucket: a season ID would mean every episode in it. */
export const HISTORY_BUCKETS = ["movies", "shows", "episodes"] as const;

// ── History ────────────────────────────────────────────────────────────────

const seasonNumberJson = { type: "integer", minimum: 0, maximum: 1_000, description: "Season number; 0 is specials." } as const;
const episodeNumberJson = { type: "integer", minimum: 0, maximum: 10_000, description: "Episode number within the season." } as const;

const withWatchedAt = (properties: Record<string, JsonSchemaDocument>, watched: boolean): Record<string, JsonSchemaDocument> =>
  watched ? { ...properties, watchedAt: watchedAtJson } : properties;

/** `{ ids }` (plus `watchedAt` for additions) for a movie or an individual episode. */
const historyItemJson = (kind: IdKind, watched: boolean): JsonSchemaDocument => ({
  type: "object",
  properties: withWatchedAt({ ids: idsJsonFor(kind) }, watched),
  required: ["ids"],
  additionalProperties: false,
});

/** A show with explicitly enumerated seasons and episodes. Bare shows and seasons are refused. */
const historyShowJson = (watched: boolean): JsonSchemaDocument => ({
  type: "object",
  description:
    "A show plus the exact episodes, by season and episode number. `seasons` and each season's `episodes` are required and must not be empty: a whole show or season is not accepted.",
  properties: withWatchedAt(
    {
      ids: idsJsonFor("show"),
      seasons: {
        type: "array",
        minItems: 1,
        maxItems: MAX_HISTORY_ITEMS,
        items: {
          type: "object",
          properties: withWatchedAt(
            {
              number: seasonNumberJson,
              episodes: {
                type: "array",
                minItems: 1,
                maxItems: MAX_HISTORY_ITEMS,
                items: {
                  type: "object",
                  properties: withWatchedAt({ number: episodeNumberJson }, watched),
                  required: ["number"],
                  additionalProperties: false,
                },
              },
            },
            watched,
          ),
          required: ["number", "episodes"],
          additionalProperties: false,
        },
      },
    },
    watched,
  ),
  required: ["ids", "seasons"],
  additionalProperties: false,
});

interface HistoryEpisodeNumber {
  readonly number: number;
  readonly watchedAt?: string;
}
interface HistorySeason {
  readonly number: number;
  readonly watchedAt?: string;
  readonly episodes: readonly HistoryEpisodeNumber[];
}
export interface HistoryItem {
  readonly ids: TraktIds;
  readonly watchedAt?: string;
}
export interface HistoryShow extends HistoryItem {
  readonly seasons: readonly HistorySeason[];
}

const cap = `at most ${MAX_HISTORY_ITEMS}`;

/** Input fields shared by history.add (`watched: true`) and history.remove. */
export const historyInput = (watched: boolean) => ({
  movies: boundedArray<HistoryItem>(historyItemJson("movie", watched), MAX_HISTORY_ITEMS, `Individual movies by explicit IDs (${cap}).`).optional(),
  episodes: boundedArray<HistoryItem>(
    historyItemJson("episode", watched),
    MAX_HISTORY_ITEMS,
    `Individual episodes by the episode's own IDs (${cap}).`,
  ).optional(),
  shows: boundedArray<HistoryShow>(
    historyShowJson(watched),
    MAX_HISTORY_ITEMS,
    `Episodes addressed as show IDs + season number + episode numbers (${cap} episodes in total). Every show must list seasons, and every season must list episodes.`,
  ).optional(),
});
