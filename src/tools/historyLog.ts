/**
 * The write log: this app's own record of every Trakt write it made (not your Trakt watch
 * history). Listing and reading run without approval; `historyLog.undo` reverses one entry once,
 * asking for approval only when the reversal itself removes data (see `undoApproval`).
 */
import { boolean, object } from "apps";
import { readTool, undoTool } from "../define.js";
import { ownerOf, journalNow } from "../journal/record.js";
import { entryId, getEntry, listEntries, LOG_MAX_AGE_DAYS, LOG_MAX_ENTRIES, type LogEntry } from "../journal/store.js";
import { refusalFor, undoEntry } from "../journal/undo.js";
import { finish } from "../sanitize.js";
import { dateTimeSchema, enumOf, limitSchema, pageSchema, patternString } from "../schemas.js";
import { isoDateTime } from "../validation.js";
import { paging } from "./common.js";

/** Every tool whose calls are logged, plus the undo tool itself. */
export const LOGGED_TOOLS = [
  "checkin.movie",
  "checkin.episode",
  "watchlist.add",
  "watchlist.remove",
  "ratings.add",
  "ratings.remove",
  "history.add",
  "history.remove",
  "recommendations.hide",
  "recommendations.unhide",
  "lists.create",
  "lists.addItems",
  "lists.removeItems",
  "playback.remove",
  "comments.delete",
  "historyLog.undo",
] as const;

const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const entryIdSchema = patternString(UUID_PATTERN, "Write log entry ID (from historyLog.list or a write's historyLog.entryId).", 36);

/** The short form `historyLog.list` returns. */
function summarize(entry: LogEntry) {
  return {
    id: entry.id,
    created_at: entry.created_at,
    tool: entry.tool,
    outcome: entry.outcome,
    reversible: entry.reversible,
    can_undo: entry.can_undo,
    undo_action: entry.undo_action,
    undo_requires_approval: entry.undo_requires_approval,
    undo_note: entry.undo_note,
    irreversible_reason: entry.irreversible_reason,
    undo_state: entry.undo_state,
    undone_at: entry.undone_at,
    undo_summary: entry.undo_summary,
  };
}

export const historyLogList = readTool(
  {
    title: "List write log",
    description: `This app's log of Trakt writes it made for you (not your Trakt watch history), newest first: tool, time, outcome, and whether and how each can be undone. Keeps the newest ${LOG_MAX_ENTRIES} entries per account for up to ${LOG_MAX_AGE_DAYS} days.`,
    input: object({
      tool: enumOf(LOGGED_TOOLS, "Only entries from this tool, such as watchlist.add.").optional(),
      reversibleOnly: boolean({ description: "Only entries historyLog.undo would accept now (reversible and not yet undone)." }).optional(),
      includeUndone: boolean({ description: "Include entries that were already undone (default true)." }).optional(),
      since: dateTimeSchema("Only entries at or after this ISO 8601 UTC time.").optional(),
      page: pageSchema,
      limit: limitSchema(100, 20),
    }),
  },
  async (context, input) => {
    const { page, limit } = paging(input, 100, 20);
    const since = input.since === undefined ? undefined : Date.parse(isoDateTime(input.since, "since"));
    const { entries, total } = listEntries(context.sql, ownerOf(context), journalNow(), {
      limit,
      offset: (page - 1) * limit,
      tool: input.tool,
      reversibleOnly: input.reversibleOnly,
      includeUndone: input.includeUndone,
      since,
    });
    return finish(
      entries.map((entry) => summarize(entry)),
      { pagination: { page, limit, pageCount: Math.max(1, Math.ceil(total / limit)), itemCount: total } },
    );
  },
);

export const historyLogGet = readTool(
  {
    title: "Get write log entry",
    description:
      "One write log entry in full: the exact request sent to Trakt (path and body, never credentials), Trakt's answer in summary, the stored undo plan, and whether historyLog.undo would run it now (and why not).",
    input: object({ id: entryIdSchema }),
  },
  async (context, input) => {
    const entry = getEntry(context.sql, ownerOf(context), journalNow(), entryId(input.id));
    return finish(
      {
        ...summarize(entry),
        method: entry.method,
        route: entry.route,
        request: entry.request,
        response_summary: entry.response_summary,
        undo_payload: entry.undo_payload,
        undo_refusal: refusalFor(entry, true),
      },
      { raw: true },
    );
  },
);

export const historyLogUndo = undoTool(
  {
    title: "Undo a logged write",
    description:
      "Reverse one write log entry, once. Entries whose reversal only adds or restores data (re-add to the watchlist or a list, unhide or re-hide a recommendation) run without approval. Entries whose reversal removes data from Trakt (remove what was added to the watchlist, a list, ratings or history; delete a created list; cancel a check-in) are refused unless allowRemoval is true, and that call asks the user to approve; say exactly what will be removed first. Irreversible entries (deleted comments, deleted playback progress, removed ratings or plays) and entries already undone are refused without changing anything. Read the entry's undo_note first (for ratings.add, an earlier rating value is not restored). The result's undone is true only when Trakt confirmed every item changed; otherwise effect is partial, no_effect or unconfirmed, with counts.",
    input: object({
      id: entryIdSchema,
      allowRemoval: boolean({
        description: "Set true only to undo an entry whose undo_requires_approval is true; the call then asks the user to approve.",
      }).optional(),
    }),
  },
  async (context, input) => {
    const result = await undoEntry(context, entryId(input.id), input.allowRemoval === true);
    return finish(result, { raw: true });
  },
);

export const historyLogTools = { list: historyLogList, get: historyLogGet, undo: historyLogUndo };
