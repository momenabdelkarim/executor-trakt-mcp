/**
 * The user's library: watchlist, ratings and watch history. Additions run without approval;
 * every removal requires a person's approval and explicit IDs. History writes take only
 * individual movies, individual episodes and play IDs, at most 25 per call: never a whole show
 * or season.
 */
import { array, object } from "apps";
import { destructiveTool, readTool, writeTool } from "../define.js";
import { TraktInputError } from "../errors.js";
import { traktRequest } from "../http.js";
import { finish } from "../sanitize.js";
import { boundedArray, dateTimeSchema, enumOf, integer, limitSchema, pageSchema, positiveId } from "../schemas.js";
import { buildSyncBody } from "../sync.js";
import { integerInRange, isoDateTime, joinPath, oneOf, positiveSafeInteger, traktPath } from "../validation.js";
import { extendedFull, fixedPath, fullSchema, getResult, paging, slicePage } from "./common.js";
import { MAX_HISTORY_ITEMS } from "../constants.js";
import { HISTORY_BUCKETS, MEDIA_BUCKETS, historyInput, idItem, notedItem, ratedItem } from "./items.js";
import { HISTORY_REMOVE_REASON, RATINGS_REMOVE_REASON, planHistoryAdd, planRatingsAdd, planWatchlistAdd, planWatchlistRemove, type PlanResult } from "../journal/plans.js";
import { journaledRequest, withLog, type JournalContext } from "../journal/record.js";

const MEDIA_TYPES = ["movies", "shows", "seasons", "episodes"] as const;
const WATCHLIST_SORT = ["rank", "added", "released", "title"] as const;
const SORT_HOW = ["asc", "desc"] as const;
const RATING_TYPES = ["all", "movies", "shows", "seasons", "episodes"] as const;

/** POST a sync body, record it in the write log, and return Trakt's answer with the log receipt. */
const postSync = async (
  context: JournalContext,
  tool: string,
  path: string,
  body: unknown,
  plan: (response: unknown, sentAt: { start: number; end: number }) => PlanResult,
) => {
  const { response, log } = await journaledRequest(context, {
    tool,
    request: { method: "POST", target: fixedPath(path), body },
    plan: (answer, sentAt) => plan(answer.data, sentAt),
  });
  return withLog(finish(response.data), log);
};

const irreversible = (reason: string) => (): PlanResult => ({ undo: null, reason });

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
      movies: array(notedItem("movie")).optional(),
      shows: array(notedItem("show")).optional(),
      seasons: array(notedItem("season")).optional(),
      episodes: array(notedItem("episode")).optional(),
    }),
    idempotent: true,
  },
  async (context, input) => {
    const body = buildSyncBody(input, MEDIA_BUCKETS, { notes: true });
    return postSync(context, "watchlist.add", "/sync/watchlist", body, (data) => planWatchlistAdd(body, data));
  },
);

export const watchlistRemove = destructiveTool(
  {
    title: "Remove from watchlist",
    description: "Remove movies, shows, seasons or episodes from your watchlist. Explicit IDs only.",
    input: object({
      movies: array(idItem("movie")).optional(),
      shows: array(idItem("show")).optional(),
      seasons: array(idItem("season")).optional(),
      episodes: array(idItem("episode")).optional(),
    }),
  },
  async (context, input) => {
    const body = buildSyncBody(input, MEDIA_BUCKETS, {});
    return postSync(context, "watchlist.remove", "/sync/watchlist/remove", body, (data) => planWatchlistRemove(body, data));
  },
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
      movies: array(ratedItem("movie")).optional(),
      shows: array(ratedItem("show")).optional(),
      seasons: array(ratedItem("season")).optional(),
      episodes: array(ratedItem("episode")).optional(),
    }),
    idempotent: true,
  },
  async (context, input) => {
    const body = buildSyncBody(input, MEDIA_BUCKETS, { rating: "required", ratedAt: true });
    return postSync(context, "ratings.add", "/sync/ratings", body, (data) => planRatingsAdd(body, data));
  },
);

export const ratingsRemove = destructiveTool(
  {
    title: "Remove ratings",
    description: "Remove your ratings from movies, shows, seasons or episodes. Explicit IDs only.",
    input: object({
      movies: array(idItem("movie")).optional(),
      shows: array(idItem("show")).optional(),
      seasons: array(idItem("season")).optional(),
      episodes: array(idItem("episode")).optional(),
    }),
  },
  async (context, input) =>
    postSync(context, "ratings.remove", "/sync/ratings/remove", buildSyncBody(input, MEDIA_BUCKETS, {}), irreversible(RATINGS_REMOVE_REASON)),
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
      `Record plays of individual movies and individual episodes by explicit IDs, at most ${MAX_HISTORY_ITEMS} per call. Address an episode by its own IDs, or by show IDs plus season and episode numbers; every show must list its seasons and every season its episodes. A whole show or season is never accepted. Trakt does not de-duplicate: adding the same play twice records two plays, so check history.get first when unsure.`,
    input: object(historyInput(true)),
  },
  async (context, input) => {
    const body = buildSyncBody(input, HISTORY_BUCKETS, { watchedAt: true, showSeasons: true, explicitEpisodes: true, maxItems: MAX_HISTORY_ITEMS });
    return postSync(context, "history.add", "/sync/history", body, (data, sentAt) => planHistoryAdd(body, data, sentAt));
  },
);

export const historyRemove = destructiveTool(
  {
    title: "Remove from watch history",
    description:
      `Remove plays from your history, at most ${MAX_HISTORY_ITEMS} per call. Prefer historyIds (each history entry's \`id\` from history.get), which delete single plays. Removing a movie or an individual episode removes all of its plays. Episodes may be addressed by show IDs plus season and episode numbers, but every show must list its seasons and every season its episodes: a whole show or season is never accepted. Explicit IDs only.`,
    input: object({
      ...historyInput(false),
      historyIds: boundedArray<number>(
        { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "A history entry `id` from history.get." },
        MAX_HISTORY_ITEMS,
        `History play IDs from history.get (at most ${MAX_HISTORY_ITEMS}).`,
      ).optional(),
    }),
  },
  async (context, input) =>
    postSync(
      context,
      "history.remove",
      "/sync/history/remove",
      buildSyncBody(
        input,
        HISTORY_BUCKETS,
        { showSeasons: true, explicitEpisodes: true, maxItems: MAX_HISTORY_ITEMS },
        { historyIds: input.historyIds ?? [] },
      ),
      irreversible(HISTORY_REMOVE_REASON),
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
