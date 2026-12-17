/**
 * Movie and show catalog reads: details, charts, ratings, stats and related titles. Movies and
 * shows share the same Trakt routes, so one factory builds both sets.
 */
import { boolean, object } from "apps";
import { readTool } from "../define.js";
import { limitSchema, mediaIdSchema, pageSchema } from "../schemas.js";
import { joinPath, mediaId, traktPath } from "../validation.js";
import { extendedFull, fixedPath, fullSchema, getResult, isRecord, paging } from "./common.js";

type Kind = "movies" | "shows";

const noun = (kind: Kind) => (kind === "movies" ? "movie" : "show");

const idSchema = (kind: Kind) =>
  mediaIdSchema(`The ${noun(kind)}'s Trakt ID, Trakt slug or IMDb ID (from search).`);

function catalogTools(kind: Kind) {
  const label = noun(kind);
  const Label = label === "movie" ? "Movie" : "Show";

  const get = readTool(
    {
      title: `${Label} details`,
      description: `Details for one ${label}: title, year, IDs, overview, runtime, genres, rating and more.`,
      input: object({ id: idSchema(kind), full: fullSchema(true) }),
    },
    async (context, input) =>
      getResult(
        context,
        joinPath(fixedPath(`/${kind}`), traktPath`/${mediaId(input.id)}`),
        { extended: extendedFull(input.full, true) },
        { compact: { rootKind: label } },
      ),
  );

  const chart = (name: "trending" | "popular" | "anticipated", title: string, description: string) =>
    readTool(
      {
        title,
        description,
        input: object({ page: pageSchema, limit: limitSchema(), full: fullSchema(false) }),
      },
      async (context, input) => {
        const { page, limit } = paging(input);
        return getResult(
          context,
          fixedPath(`/${kind}/${name}`),
          { page, limit, extended: extendedFull(input.full, false) },
          { compact: { rootKind: label } },
        );
      },
    );

  const ratings = readTool(
    {
      title: `${Label} ratings`,
      description: `Trakt community rating for one ${label}: average, vote count and the 1-10 distribution.`,
      input: object({ id: idSchema(kind) }),
    },
    async (context, input) => getResult(context, joinPath(fixedPath(`/${kind}`), traktPath`/${mediaId(input.id)}/ratings`)),
  );

  const stats = readTool(
    {
      title: `${Label} stats`,
      description: `Trakt statistics for one ${label}: watchers, plays, collectors, comments, lists and votes.`,
      input: object({ id: idSchema(kind) }),
    },
    async (context, input) => getResult(context, joinPath(fixedPath(`/${kind}`), traktPath`/${mediaId(input.id)}/stats`)),
  );

  const related = readTool(
    {
      title: `Related ${kind}`,
      description: `${Label}s related to one ${label}.`,
      input: object({ id: idSchema(kind), page: pageSchema, limit: limitSchema(), full: fullSchema(false) }),
    },
    async (context, input) => {
      const { page, limit } = paging(input);
      return getResult(
        context,
        joinPath(fixedPath(`/${kind}`), traktPath`/${mediaId(input.id)}/related`),
        { page, limit, extended: extendedFull(input.full, false) },
        { compact: { rootKind: label } },
      );
    },
  );

  return {
    get,
    trending: chart("trending", `Trending ${kind}`, `${Label}s being watched right now on Trakt, most watchers first.`),
    popular: chart("popular", `Popular ${kind}`, `The most popular ${kind} on Trakt.`),
    anticipated: chart("anticipated", `Anticipated ${kind}`, `Upcoming ${kind} with the most list adds on Trakt.`),
    ratings,
    stats,
    related,
  };
}

const movieCatalog = catalogTools("movies");
const showCatalog = catalogTools("shows");

export const movieBoxOffice = readTool(
  {
    title: "Box office",
    description: "The top 10 grossing movies in US theaters last weekend.",
    input: object({ full: fullSchema(false) }),
  },
  async (context, input) =>
    getResult(context, fixedPath("/movies/boxoffice"), { extended: extendedFull(input.full, false) }),
);

/** Progress without per-episode detail unless asked: season totals only. */
function summarizeProgress(data: unknown): unknown {
  if (!isRecord(data)) return data;
  const { seasons, ...rest } = data;
  return {
    ...rest,
    seasons: Array.isArray(seasons)
      ? seasons.map((season) =>
          isRecord(season)
            ? { number: season.number, title: season.title, aired: season.aired, completed: season.completed }
            : season,
        )
      : seasons,
  };
}

const progressInput = object({
  id: idSchema("shows"),
  includeEpisodes: boolean({ description: "Include every episode's status (default false: season totals only)." }).optional(),
  hidden: boolean({ description: "Include seasons hidden from progress (default false)." }).optional(),
  specials: boolean({ description: "Include specials, season 0 (default false)." }).optional(),
  countSpecials: boolean({ description: "Count specials in the completion totals (default false)." }).optional(),
});

const progressTool = (which: "watched" | "collection", title: string, description: string) =>
  readTool({ title, description, input: progressInput }, async (context, input) =>
    getResult(
      context,
      joinPath(traktPath`/shows/${mediaId(input.id)}`, fixedPath(`/progress/${which}`)),
      { hidden: input.hidden, specials: input.specials, count_specials: input.countSpecials },
      input.includeEpisodes === true ? {} : { transform: summarizeProgress },
    ),
  );

export const showWatchedProgress = progressTool(
  "watched",
  "Show watched progress",
  "Your watched progress for one show: episodes aired and completed, last watched, and the next episode to watch.",
);

export const showCollectionProgress = progressTool(
  "collection",
  "Show collection progress",
  "Your collection progress for one show: episodes aired and collected, and the next episode to collect.",
);

export const movieTools = {
  get: movieCatalog.get,
  trending: movieCatalog.trending,
  popular: movieCatalog.popular,
  anticipated: movieCatalog.anticipated,
  boxOffice: movieBoxOffice,
  ratings: movieCatalog.ratings,
  stats: movieCatalog.stats,
  related: movieCatalog.related,
};

export const showTools = {
  get: showCatalog.get,
  trending: showCatalog.trending,
  popular: showCatalog.popular,
  anticipated: showCatalog.anticipated,
  ratings: showCatalog.ratings,
  stats: showCatalog.stats,
  related: showCatalog.related,
  watchedProgress: showWatchedProgress,
  collectionProgress: showCollectionProgress,
};
