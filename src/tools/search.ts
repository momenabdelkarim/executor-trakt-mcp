/** Search: text search and external-ID lookup. Start here to get the IDs every other tool takes. */
import { array, object, string } from "apps";
import { readTool } from "../define.js";
import { enumOf, limitSchema, pageSchema, patternString } from "../schemas.js";
import {
  enumSegment,
  imdbId,
  numericIdString,
  oneOf,
  traktPath,
  userText,
} from "../validation.js";
import { TraktInputError } from "../errors.js";
import { extendedFull, fullSchema, getResult, paging } from "./common.js";

const SEARCH_TYPES = ["movie", "show", "episode", "person", "list"] as const;
const ID_TYPES = ["trakt", "imdb", "tmdb", "tvdb"] as const;

export const searchQuery = readTool(
  {
    title: "Search Trakt",
    description:
      "Text search for movies, shows, episodes, people and lists, best match first. Each result carries ids (trakt, slug, imdb, tmdb, tvdb) to pass to the other tools. Characters such as + - ! ( ) : / have special meaning; escape them with a backslash to search literally.",
    input: object({
      query: string({ minLength: 1, description: "Search text, up to 200 characters." }),
      types: array(enumOf(SEARCH_TYPES, "A result type: movie, show, episode, person or list.")).optional(),
      years: patternString("^[0-9]{4}(?:-[0-9]{4})?$", "Optional release year or range, such as 1999 or 1990-1999.", 9).optional(),
      page: pageSchema,
      limit: limitSchema(50),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const query = userText(input.query, "query", 200);
    const types = enumSegment(input.types ?? ["movie", "show"], SEARCH_TYPES, "types");
    if (input.years !== undefined && !/^[0-9]{4}(?:-[0-9]{4})?$/.test(input.years)) {
      throw new TraktInputError("years must be a year such as 1999 or a range such as 1990-1999.");
    }
    const { page, limit } = paging(input, 50);
    return getResult(context, traktPath`/search/${types}`, {
      query,
      years: input.years,
      page,
      limit,
      extended: extendedFull(input.full, false),
    });
  },
);

export const searchById = readTool(
  {
    title: "Look up by ID",
    description:
      "Find a movie, show, episode, person or list by a Trakt, IMDb, TMDB or TVDB ID. TMDB, TVDB and Trakt IDs repeat across types, so pass `type` with them.",
    input: object({
      idType: enumOf(ID_TYPES, "Which ID system `id` belongs to: trakt, imdb, tmdb or tvdb."),
      id: patternString("^(?:[1-9][0-9]{0,15}|(?:tt|nm)[0-9]{5,12})$", "The ID: digits for trakt/tmdb/tvdb, tt… or nm… for imdb.", 20),
      type: enumOf(SEARCH_TYPES, "Limit results to this type.").optional(),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const idType = oneOf(input.idType, ID_TYPES, "idType");
    const id = idType === "imdb" ? imdbId(input.id, "id") : numericIdString(input.id, "id");
    const type = input.type === undefined ? undefined : oneOf(input.type, SEARCH_TYPES, "type");
    return getResult(context, traktPath`/search/${idType}/${id}`, {
      type,
      extended: extendedFull(input.full, false),
    });
  },
);

export const searchTools = { query: searchQuery, byId: searchById };
