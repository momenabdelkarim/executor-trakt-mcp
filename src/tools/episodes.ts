/** Seasons and episodes of a show. */
import { boolean, object } from "apps";
import { readTool } from "../define.js";
import { integer, mediaIdSchema } from "../schemas.js";
import { integerInRange, mediaId, traktPath } from "../validation.js";
import { extendedFull, fullSchema, getResult } from "./common.js";

const showId = mediaIdSchema("The show's Trakt ID, Trakt slug or IMDb ID (from search).");
const seasonNumber = integer(0, 1_000, "Season number; 0 is specials.");
const episodeNumber = integer(0, 10_000, "Episode number within the season.");

const season = (value: unknown) => integerInRange(value, "season", 0, 1_000);
const episode = (value: unknown) => integerInRange(value, "episode", 0, 10_000);

export const seasonsList = readTool(
  {
    title: "Show seasons",
    description: "All seasons of a show, with episode counts. Set withEpisodes to also list each season's episodes.",
    input: object({
      id: showId,
      withEpisodes: boolean({ description: "Include each season's episodes (default false)." }).optional(),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const extended = [input.full === true ? "full" : undefined, input.withEpisodes === true ? "episodes" : undefined]
      .filter((part): part is string => part !== undefined)
      .join(",");
    return getResult(
      context,
      traktPath`/shows/${mediaId(input.id)}/seasons`,
      { extended: extended === "" ? undefined : extended },
      { compact: { rootKind: "season" } },
    );
  },
);

export const seasonEpisodes = readTool(
  {
    title: "Season episodes",
    description: "Every episode in one season of a show, with titles, numbers, IDs and air dates.",
    input: object({ id: showId, season: seasonNumber, full: fullSchema(true) }),
  },
  async (context, input) =>
    getResult(
      context,
      traktPath`/shows/${mediaId(input.id)}/seasons/${season(input.season)}`,
      { extended: extendedFull(input.full, true) },
      { compact: { rootKind: "episode" } },
    ),
);

const episodeInput = object({ id: showId, season: seasonNumber, episode: episodeNumber });
const episodePath = (input: { readonly id: string; readonly season: number; readonly episode: number }) =>
  traktPath`/shows/${mediaId(input.id)}/seasons/${season(input.season)}/episodes/${episode(input.episode)}`;

export const episodeGet = readTool(
  {
    title: "Episode details",
    description: "Details for one episode: title, IDs, overview, air date, runtime and rating.",
    input: object({ id: showId, season: seasonNumber, episode: episodeNumber, full: fullSchema(true) }),
  },
  async (context, input) =>
    getResult(context, episodePath(input), { extended: extendedFull(input.full, true) }, { compact: { rootKind: "episode" } }),
);

export const episodeRatings = readTool(
  {
    title: "Episode ratings",
    description: "Trakt community rating for one episode: average, vote count and distribution.",
    input: episodeInput,
  },
  async (context, input) => {
    const base = episodePath(input);
    return getResult(context, { path: `${base.path}/ratings`, route: `${base.route}/ratings` });
  },
);

export const episodeStats = readTool(
  {
    title: "Episode stats",
    description: "Trakt statistics for one episode: watchers, plays, collectors, comments, lists and votes.",
    input: episodeInput,
  },
  async (context, input) => {
    const base = episodePath(input);
    return getResult(context, { path: `${base.path}/stats`, route: `${base.route}/stats` });
  },
);

export const seasonTools = { list: seasonsList, episodes: seasonEpisodes };
export const episodeTools = { get: episodeGet, ratings: episodeRatings, stats: episodeStats };
