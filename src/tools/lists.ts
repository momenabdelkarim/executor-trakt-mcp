/**
 * Personal lists. Listing, reading, creating a list and adding items run without approval;
 * removing items requires approval. Deleting or editing a whole list is deliberately not offered.
 */
import { array, boolean, object, string } from "apps";
import { destructiveTool, readTool, writeTool } from "../define.js";
import { TraktInputError } from "../errors.js";
import { traktRequest } from "../http.js";
import { UNTRUSTED_NOTICE, compact, finish, wrapUntrusted, type Json } from "../sanitize.js";
import { enumOf, limitSchema, listIdSchema, pageSchema, userSlugSchema } from "../schemas.js";
import { buildSyncBody } from "../sync.js";
import { joinPath, listId, oneOf, traktPath, userSlug, userText } from "../validation.js";
import { extendedFull, fixedPath, fullSchema, isRecord, paging } from "./common.js";
import { idItem, notedItem } from "./items.js";
import { planListAddItems, planListCreate, planListRemoveItems } from "../journal/plans.js";
import { journaledRequest, withLog } from "../journal/record.js";

const ITEM_TYPES = ["movie", "show", "season", "episode", "person"] as const;
const LIST_SORT = [
  "rank",
  "added",
  "title",
  "released",
  "runtime",
  "popularity",
  "percentage",
  "votes",
  "my_rating",
  "watched",
  "collected",
] as const;
const SORT_HOW = ["asc", "desc"] as const;
const PRIVACY = ["private", "link", "friends", "public"] as const;
/**
 * Trakt's OpenAPI documents movies, shows, seasons and episodes for adding to and removing from
 * personal lists; people are not offered for writes.
 */
const LIST_BUCKETS = ["movies", "shows", "seasons", "episodes"] as const;

export const listsMine = readTool(
  {
    title: "My lists",
    description: "Your personal lists with their IDs, slugs, privacy and item counts.",
    input: object({}),
  },
  async (context) => {
    const response = await traktRequest(context, { method: "GET", target: fixedPath("/users/me/lists") });
    return finish(response.data);
  },
);

/** Notes on another user's list are text that user wrote: wrap them as untrusted. */
function wrapForeignNotes(data: unknown): Json {
  const items = Array.isArray(data) ? data : [];
  return items.map((item) => {
    const kept = compact(item);
    if (!isRecord(item) || !isRecord(kept)) return kept ?? null;
    const out: Record<string, Json> = { ...kept };
    if (typeof item.notes === "string" && item.notes.trim() !== "") out.notes = wrapUntrusted(item.notes, 500);
    return out;
  });
}

export const listsItems = readTool(
  {
    title: "List items",
    description:
      "Items on a personal list: yours by default, or another user's public list (for example one found with search). Optionally filter by type and sort (sorting needs a type).",
    input: object({
      list: listIdSchema,
      user: userSlugSchema.optional(),
      type: enumOf(ITEM_TYPES, "Only this type: movie, show, season, episode or person.").optional(),
      sortBy: enumOf(LIST_SORT, "Sort field (requires type).").optional(),
      sortHow: enumOf(SORT_HOW, "Sort direction (default asc).").optional(),
      page: pageSchema,
      limit: limitSchema(),
      full: fullSchema(false),
    }),
  },
  async (context, input) => {
    const user = userSlug(input.user);
    const { page, limit } = paging(input);
    let target = traktPath`/users/${user}/lists/${listId(input.list)}/items`;
    if (input.type !== undefined) {
      target = joinPath(target, fixedPath(`/${oneOf(input.type, ITEM_TYPES, "type")}`));
      if (input.sortBy !== undefined) {
        const sortBy = oneOf(input.sortBy, LIST_SORT, "sortBy");
        const sortHow = oneOf(input.sortHow ?? "asc", SORT_HOW, "sortHow");
        target = joinPath(target, fixedPath(`/${sortBy}/${sortHow}`));
      }
    } else if (input.sortBy !== undefined) {
      throw new TraktInputError("sortBy needs a type (movie, show, season, episode or person).");
    }
    const response = await traktRequest(context, {
      method: "GET",
      target,
      query: { page, limit, extended: extendedFull(input.full, false) },
    });
    if (user === "me") return finish(response.data, { pagination: response.pagination });
    return finish(wrapForeignNotes(response.data), {
      raw: true,
      pagination: response.pagination,
      notice: UNTRUSTED_NOTICE,
    });
  },
);

/** What to keep of a created list: its IDs, name and privacy. */
function listSummary(data: unknown): unknown {
  if (!isRecord(data)) return null;
  return { ids: data.ids, name: data.name, privacy: data.privacy };
}

export const listsCreate = writeTool(
  {
    title: "Create a list",
    description: "Create a personal list. It is private unless you choose another privacy level.",
    input: object({
      name: string({ minLength: 1, description: "List name, up to 100 characters." }),
      description: string({ description: "Optional description, up to 2,000 characters." }).optional(),
      privacy: enumOf(PRIVACY, "private (default), link, friends or public.").optional(),
      displayNumbers: boolean({ description: "Number the items (default false)." }).optional(),
      allowComments: boolean({ description: "Allow comments (Trakt default true)." }).optional(),
      sortBy: enumOf(LIST_SORT, "Default sort field (default rank).").optional(),
      sortHow: enumOf(SORT_HOW, "Default sort direction (default asc).").optional(),
    }),
  },
  async (context, input) => {
    const body: Record<string, unknown> = {
      name: userText(input.name, "name", 100),
      privacy: oneOf(input.privacy ?? "private", PRIVACY, "privacy"),
    };
    if (input.description !== undefined) body.description = userText(input.description, "description", 2_000);
    if (input.displayNumbers !== undefined) body.display_numbers = input.displayNumbers;
    if (input.allowComments !== undefined) body.allow_comments = input.allowComments;
    if (input.sortBy !== undefined) body.sort_by = oneOf(input.sortBy, LIST_SORT, "sortBy");
    if (input.sortHow !== undefined) body.sort_how = oneOf(input.sortHow, SORT_HOW, "sortHow");
    const { response, log } = await journaledRequest(context, {
      tool: "lists.create",
      request: { method: "POST", target: fixedPath("/users/me/lists"), body },
      plan: (answer) => planListCreate(answer.data),
      summarize: (answer) => listSummary(answer.data),
    });
    return withLog(finish(response.data), log);
  },
);

export const listsAddItems = writeTool(
  {
    title: "Add items to a list",
    description:
      "Add movies, shows, seasons or episodes to one of your lists by explicit IDs. Optional per-item notes need Trakt VIP.",
    input: object({
      list: listIdSchema,
      movies: array(notedItem("movie")).optional(),
      shows: array(notedItem("show")).optional(),
      seasons: array(notedItem("season")).optional(),
      episodes: array(notedItem("episode")).optional(),
    }),
    idempotent: true,
  },
  async (context, input) => {
    const list = listId(input.list);
    const body = buildSyncBody(input, LIST_BUCKETS, { notes: true });
    const { response, log } = await journaledRequest(context, {
      tool: "lists.addItems",
      request: { method: "POST", target: traktPath`/users/me/lists/${list}/items`, body },
      plan: (answer) => planListAddItems(list, body, answer.data),
    });
    return withLog(finish(response.data), log);
  },
);

export const listsRemoveItems = destructiveTool(
  {
    title: "Remove items from a list",
    description: "Remove movies, shows, seasons or episodes from one of your lists. Explicit IDs only.",
    input: object({
      list: listIdSchema,
      movies: array(idItem("movie")).optional(),
      shows: array(idItem("show")).optional(),
      seasons: array(idItem("season")).optional(),
      episodes: array(idItem("episode")).optional(),
    }),
  },
  async (context, input) => {
    const list = listId(input.list);
    const body = buildSyncBody(input, LIST_BUCKETS, {});
    const { response, log } = await journaledRequest(context, {
      tool: "lists.removeItems",
      request: { method: "POST", target: traktPath`/users/me/lists/${list}/items/remove`, body },
      plan: (answer) => planListRemoveItems(list, body, answer.data),
    });
    return withLog(finish(response.data), log);
  },
);

export const listTools = {
  mine: listsMine,
  items: listsItems,
  create: listsCreate,
  addItems: listsAddItems,
  removeItems: listsRemoveItems,
};
