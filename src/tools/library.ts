/**
 * The user's library: watchlist, ratings and watch history. Additions run without approval;
 * every removal requires a person's approval and explicit IDs.
 */
import { array, object } from "apps";
import { destructiveTool, readTool, writeTool } from "../define.js";
import { TraktInputError } from "../errors.js";
import { traktRequest } from "../http.js";
import { finish } from "../sanitize.js";
import { dateTimeSchema, enumOf, integer, limitSchema, pageSchema, positiveId } from "../schemas.js";
import { buildSyncBody } from "../sync.js";
import { integerInRange, isoDateTime, joinPath, oneOf, positiveSafeInteger, traktPath } from "../validation.js";
import { extendedFull, fixedPath, fullSchema, getResult, paging, slicePage } from "./common.js";
import { MEDIA_BUCKETS, idItem, notedItem, ratedItem, removeShowItem, watchedItem, watchedShowItem } from "./items.js";

const MEDIA_TYPES = ["movies", "shows", "seasons", "episodes"] as const;
const WATCHLIST_SORT = ["rank", "added", "released", "title"] as const;
const SORT_HOW = ["asc", "desc"] as const;
const RATING_TYPES = ["all", "movies", "shows", "seasons", "episodes"] as const;

const postSync = async (context: Parameters<typeof traktRequest>[0], path: string, body: unknown) => {
  const response = await traktRequest(context, { method: "POST", target: fixedPath(path), body });
  return finish(response.data);
};

// ── Watchlist ──────────────────────────────────────────────────────────────

export const watchlistGet = readTool(
  {
    title: "Get watchlist",
    description:
      "Items on your watchlist. Filter by type and sort by rank, added, released or title (sorting needs a type).",
    input: object({
      type: enumOf(MEDIA_TYPES, "Only this type: movies, shows, seasons or episodes.").optional(),
      sortBy: enumOf(WATCHLIST_SORT, "Sort field (requires type).").optional(),
      sortHow: enumOf(SORT_HOW, "Sort direction (default asc).").optional(),
      page: pageSchema,
      limit: limitSchema(),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const { page, limit } = paging(input);
    let target = fixedPath("/sync/watchlist");
    if (input.type !== undefined) {
      target = joinPath(target, fixedPath(`/${oneOf(input.type, MEDIA_TYPES, "type")}`));
      if (input.sortBy !== undefined) {
        const sortBy = oneOf(input.sortBy, WATCHLIST_SORT, "sortBy");
        const sortHow = oneOf(input.sortHow ?? "asc", SORT_HOW, "sortHow");
        target = joinPath(target, fixedPath(`/${sortBy}/${sortHow}`));
      }
    } else if (input.sortBy !== undefined) {
      throw new TraktInputError("sortBy needs a type (movies, shows, seasons or episodes).");
    }
    return getResult(context, target, { page, limit, extended: extendedFull(input.full, false) });
  },
);

export const watchlistAdd = writeTool(
  {
    title: "Add to watchlist",
    description:
      "Add movies, shows, seasons or episodes to your watchlist by explicit IDs. Optional per-item notes need Trakt VIP.",
    input: object({
      movies: array(notedItem).optional(),
      shows: array(notedItem).optional(),
      seasons: array(notedItem).optional(),
      episodes: array(notedItem).optional(),
    }),
    idempotent: true,
  },
  async (context, input) => postSync(context, "/sync/watchlist", buildSyncBody(input, MEDIA_BUCKETS, { notes: true })),
);

export const watchlistRemove = destructiveTool(
  {
    title: "Remove from watchlist",
    description: "Remove movies, shows, seasons or episodes from your watchlist. Explicit IDs only.",
    input: object({
      movies: array(idItem).optional(),
      shows: array(idItem).optional(),
      seasons: array(idItem).optional(),
      episodes: array(idItem).optional(),
    }),
  },
  async (context, input) => postSync(context, "/sync/watchlist/remove", buildSyncBody(input, MEDIA_BUCKETS, {})),
);

// ── Ratings ────────────────────────────────────────────────────────────────

export const ratingsGet = readTool(
  {
    title: "Get my ratings",
    description: "Your ratings, newest first. Filter by type and by one rating value.",
    input: object({
      type: enumOf(RATING_TYPES, "all (default), movies, shows, seasons or episodes.").optional(),
      rating: integer(1, 10, "Only items you rated exactly this (1-10).").optional(),
      page: pageSchema,
      limit: limitSchema(),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const { page, limit } = paging(input);
    const type = oneOf(input.type ?? "all", RATING_TYPES, "type");
    let target = fixedPath(`/sync/ratings/${type}`);
    if (input.rating !== undefined) target = joinPath(target, traktPath`/${integerInRange(input.rating, "rating", 1, 10)}`);
    return getResult(context, target, { page, limit, extended: extendedFull(input.full, false) });
  },
);

export const ratingsAdd = writeTool(
  {
    title: "Rate items",
    description: "Rate movies, shows, seasons or episodes from 1 to 10 by explicit IDs. Re-rating replaces the old rating.",
    input: object({
      movies: array(ratedItem).optional(),
      shows: array(ratedItem).optional(),
      seasons: array(ratedItem).optional(),
      episodes: array(ratedItem).optional(),
    }),
    idempotent: true,
  },
  async (context, input) =>
    postSync(context, "/sync/ratings", buildSyncBody(input, MEDIA_BUCKETS, { rating: "required", ratedAt: true })),
);

export const ratingsRemove = destructiveTool(
  {
    title: "Remove ratings",
    description: "Remove your ratings from movies, shows, seasons or episodes. Explicit IDs only.",
    input: object({
      movies: array(idItem).optional(),
      shows: array(idItem).optional(),
      seasons: array(idItem).optional(),
      episodes: array(idItem).optional(),
    }),
  },
  async (context, input) => postSync(context, "/sync/ratings/remove", buildSyncBody(input, MEDIA_BUCKETS, {})),
);

// ── History ────────────────────────────────────────────────────────────────

export const historyGet = readTool(
  {
    title: "Get watch history",
    description:
      "Movies and episodes you watched, most recent first. Each entry has a history `id` that history.remove accepts to delete a single play.",
    input: object({
      type: enumOf(MEDIA_TYPES, "Only this type: movies, shows, seasons or episodes.").optional(),
      id: positiveId("Trakt ID of one item, to see only its plays (requires type).").optional(),
      startAt: dateTimeSchema("Only plays at or after this ISO 8601 UTC time.").optional(),
      endAt: dateTimeSchema("Only plays at or before this ISO 8601 UTC time.").optional(),
      page: pageSchema,
      limit: limitSchema(),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const { page, limit } = paging(input);
    let target = fixedPath("/sync/history");
    if (input.type !== undefined) {
      target = joinPath(target, fixedPath(`/${oneOf(input.type, MEDIA_TYPES, "type")}`));
      if (input.id !== undefined) target = joinPath(target, traktPath`/${positiveSafeInteger(input.id, "id")}`);
    } else if (input.id !== undefined) {
      throw new TraktInputError("id needs a type (movies, shows, seasons or episodes).");
    }
    return getResult(context, target, {
      start_at: input.startAt === undefined ? undefined : isoDateTime(input.startAt, "startAt"),
      end_at: input.endAt === undefined ? undefined : isoDateTime(input.endAt, "endAt"),
      page,
      limit,
      extended: extendedFull(input.full, false),
    });
  },
);

const watchedTool = (type: "movies" | "shows", title: string, description: string) =>
  readTool(
    {
      title,
      description,
      input: object({ page: pageSchema, limit: limitSchema(), full: fullSchema(false) }),
    },
    async (context, input) => {
      const { page, limit } = paging(input);
      const extended =
        type === "shows"
          ? input.full === true
            ? "full,noseasons"
            : "noseasons"
          : extendedFull(input.full, false);
      const response = await traktRequest(context, {
        method: "GET",
        target: fixedPath(`/sync/watched/${type}`),
        query: { extended },
      });
      const { items, pagination } = slicePage(response.data, page, limit);
      return finish(items, { pagination });
    },
  );

export const historyWatchedMovies = watchedTool(
  "movies",
  "Watched movies",
  "Every movie you have watched, with play counts and last watched time. Trakt returns the whole set; this tool pages through it.",
);

export const historyWatchedShows = watchedTool(
  "shows",
  "Watched shows",
  "Every show you have watched, with play counts and last watched time (no per-episode detail; use shows.watchedProgress for that).",
);

export const historyAdd = writeTool(
  {
    title: "Add to watch history",
    description:
      "Record plays of movies, shows, seasons or episodes by explicit IDs. A show with no seasons marks every episode watched; give seasons/episodes by number to narrow it. Trakt does not de-duplicate: adding the same play twice records two plays, so check history.get first when unsure.",
    input: object({
      movies: array(watchedItem).optional(),
      shows: array(watchedShowItem).optional(),
      seasons: array(watchedItem).optional(),
      episodes: array(watchedItem).optional(),
    }),
  },
  async (context, input) =>
    postSync(context, "/sync/history", buildSyncBody(input, MEDIA_BUCKETS, { watchedAt: true, showSeasons: true })),
);

export const historyRemove = destructiveTool(
  {
    title: "Remove from watch history",
    description:
      "Remove plays from your history. Removing a movie or episode removes all its plays; a show with no seasons removes every play of every episode. To delete single plays, pass historyIds from history.get. Explicit IDs only.",
    input: object({
      movies: array(idItem).optional(),
      shows: array(removeShowItem).optional(),
      seasons: array(idItem).optional(),
      episodes: array(idItem).optional(),
      historyIds: array(positiveId("A history entry `id` from history.get.")).optional(),
    }),
  },
  async (context, input) =>
    postSync(
      context,
      "/sync/history/remove",
      buildSyncBody(input, MEDIA_BUCKETS, { showSeasons: true }, { historyIds: input.historyIds ?? [] }),
    ),
);

export const watchlistTools = { get: watchlistGet, add: watchlistAdd, remove: watchlistRemove };
export const ratingTools = { get: ratingsGet, add: ratingsAdd, remove: ratingsRemove };
export const historyTools = {
  get: historyGet,
  watchedMovies: historyWatchedMovies,
  watchedShows: historyWatchedShows,
  add: historyAdd,
  remove: historyRemove,
};
