/**
 * Input shapes for items sent to Trakt's write endpoints. Every item is identified by `ids`
 * (explicit IDs only); show items may narrow to season and episode numbers.
 */
import { array, object } from "apps";
import { dateTimeSchema, idsSchema, integer, notesSchema, watchedAtSchema } from "../schemas.js";

const seasonNumber = integer(0, 1_000, "Season number; 0 is specials.");
const episodeNumber = integer(0, 10_000, "Episode number within the season.");

export const idItem = object({ ids: idsSchema });
export const notedItem = object({ ids: idsSchema, notes: notesSchema });

export const ratedItem = object({
  ids: idsSchema,
  rating: integer(1, 10, "Your rating, 1 (weak) to 10 (totally ninja)."),
  ratedAt: dateTimeSchema("When you rated it, ISO 8601 UTC. Omit for now.").optional(),
});

export const watchedItem = object({ ids: idsSchema, watchedAt: watchedAtSchema.optional() });

/** A show to add to history: the whole show, or only some seasons/episodes by number. */
export const watchedShowItem = object({
  ids: idsSchema,
  watchedAt: watchedAtSchema.optional(),
  seasons: array(
    object({
      number: seasonNumber,
      watchedAt: watchedAtSchema.optional(),
      episodes: array(object({ number: episodeNumber, watchedAt: watchedAtSchema.optional() })).optional(),
    }),
  ).optional(),
});

/** A show to remove from history: the whole show, or only some seasons/episodes by number. */
export const removeShowItem = object({
  ids: idsSchema,
  seasons: array(
    object({
      number: seasonNumber,
      episodes: array(object({ number: episodeNumber })).optional(),
    }),
  ).optional(),
});

export const MEDIA_BUCKETS = ["movies", "shows", "seasons", "episodes"] as const;
