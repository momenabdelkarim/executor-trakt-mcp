/**
 * Reverse one write log entry. Order of work, so an undo either changes Trakt at most once or
 * changes nothing:
 *
 * 1. Check the entry: it must be this account's, reversible, not undone, and approved when its
 *    reversal removes data. Refusals here change nothing.
 * 2. Prepare: re-validate the stored payload, run any reads the undo needs (find history plays,
 *    check the list is empty, check the check-in is still active), and check the reversing request
 *    could be sent (credentials connected, call not cancelled). A refusal, failure, cancellation
 *    or timeout here changes nothing on Trakt or in the log: the entry was never claimed.
 * 3. Claim it (`undo_state = 'undoing'`) in one SQL statement, so two calls can never both send it.
 * 4. Send the one reversing request. A request never sent, or refused by Trakt (an error status),
 *    gives the claim back; no usable answer marks the entry `undo_uncertain`, so it is never sent
 *    twice. Trakt's answer is then checked against what was sent: the entry is marked `undone`
 *    only when every item changed (`undo_partial`, `undo_no_effect` or `undo_unconfirmed`
 *    otherwise), and the undo itself is recorded as a new log entry.
 *
 * Giving a claim back is best effort: once the call is cancelled, `ctx.sql` refuses statements,
 * and a failed release never replaces the error being reported.
 */
import { TraktInputError } from "../errors.js";
import { assertSendable, requestNotSent, traktRequest, type TraktRequest, type TraktResponse } from "../http.js";
import { buildSyncBody, type BucketInput } from "../sync.js";
import { fixedPath, isRecord } from "../tools/common.js";
import { listId, positiveSafeInteger, traktPath, type TraktIds } from "../validation.js";
import { outcomeOfError, ownerOf, syncSummary, journalId, journalNow, type JournalContext } from "./record.js";
import type { PlaySpec } from "./plans.js";
import { finishUndo, getEntry, releaseUndo, reserveUndo, WriteLogError, type FinishedUndoState, type LogEntry } from "./store.js";

/** The undo was refused before anything was sent to Trakt. */
export class UndoRefusedError extends Error {
  override name = "UndoRefusedError";
}

/**
 * Append a sentence to an error's message (ending the original with a period if it has none)
 * without ever throwing: an abort reason is a DOMException whose `message` is a getter, so plain
 * assignment would throw and hide the original error.
 */
function annotate(error: unknown, suffix: string): void {
  if (!(error instanceof Error)) return;
  try {
    const base = error.message.trimEnd();
    const tail = suffix.trimStart();
    const joined = base === "" ? tail : `${base}${/[.!?]$/.test(base) ? "" : "."} ${tail}`;
    Object.defineProperty(error, "message", { value: joined, configurable: true, writable: true, enumerable: false });
  } catch {
    // A frozen error keeps its message; it is still the error reported.
  }
}

const refuse = (message: string): never => {
  throw new UndoRefusedError(`${message} Nothing was changed.`);
};

/** A prepared undo: what it will do, and the single request that does it. */
interface PreparedUndo {
  readonly description: string;
  readonly request: TraktRequest;
  /**
   * How to confirm the effect from Trakt's answer: the count group to read (`added` or
   * `deleted`) and how many items were sent. Absent when a success status is the confirmation
   * (deleting a list, cancelling a check-in).
   */
  readonly counts?: { readonly key: "added" | "deleted"; readonly expected: number };
}

const SYNC_BUCKETS = ["movies", "shows", "seasons", "episodes"] as const;
const REC_BUCKETS = ["movies", "shows"] as const;

/** The stored items, validated again exactly as a tool input would be. */
function storedBody(payload: unknown, buckets: readonly ("movies" | "shows" | "seasons" | "episodes")[]): Record<string, unknown> {
  const body = isRecord(payload) ? payload.body : undefined;
  if (!isRecord(body)) refuse("The stored undo payload is malformed.");
  return buildSyncBody(body as BucketInput, buckets, {});
}

const storedList = (payload: unknown): string => {
  const list = isRecord(payload) ? payload.list : undefined;
  try {
    return listId(list);
  } catch {
    return refuse("The stored undo payload has no valid list ID.");
  }
};

const countItems = (body: Record<string, unknown>): number =>
  Object.values(body).reduce<number>((total, value) => total + (Array.isArray(value) ? value.length : 0), 0);

// ── history.add: find the plays it recorded ────────────────────────────────

const idsMatch = (sent: TraktIds, got: unknown): boolean => {
  if (!isRecord(got)) return false;
  let matched = 0;
  for (const [key, value] of Object.entries(sent)) {
    if (got[key] === undefined || got[key] === null) continue;
    if (got[key] !== value) return false;
    matched += 1;
  }
  return matched > 0;
};

const playMatches = (spec: PlaySpec, play: unknown): boolean => {
  if (!isRecord(play) || typeof play.watched_at !== "string") return false;
  const at = Date.parse(play.watched_at);
  if (!(at >= Date.parse(spec.from) && at <= Date.parse(spec.to))) return false;
  if (spec.type === "movie") return play.type === "movie" && isRecord(play.movie) && idsMatch(spec.ids, play.movie.ids);
  if (play.type !== "episode" || !isRecord(play.episode)) return false;
  if ("ids" in spec) return idsMatch(spec.ids, play.episode.ids);
  return (
    isRecord(play.show) &&
    idsMatch(spec.show, play.show.ids) &&
    play.episode.season === spec.season &&
    play.episode.number === spec.number
  );
};

const specKey = (spec: PlaySpec): string => JSON.stringify(spec);

function storedPlays(payload: unknown): PlaySpec[] {
  const plays = isRecord(payload) ? payload.plays : undefined;
  if (!Array.isArray(plays) || plays.length === 0 || plays.length > 100) refuse("The stored undo payload is malformed.");
  for (const play of plays as unknown[]) {
    const ok =
      isRecord(play) &&
      (play.type === "movie" || play.type === "episode") &&
      typeof play.from === "string" &&
      typeof play.to === "string" &&
      Number.isFinite(Date.parse(play.from)) &&
      Number.isFinite(Date.parse(play.to)) &&
      (isRecord(play.ids) || (isRecord(play.show) && typeof play.season === "number" && typeof play.number === "number"));
    if (!ok) refuse("The stored undo payload is malformed.");
  }
  return plays as PlaySpec[];
}

/**
 * The history IDs of exactly the plays `history.add` recorded: one read of the history in each
 * distinct watch-time window, then every play must match exactly as many history entries as
 * identical plays were sent. Anything else (a play already removed, an extra play of the same
 * item in the window) refuses the undo.
 */
async function findPlays(context: JournalContext, specs: readonly PlaySpec[]): Promise<number[]> {
  const windows = new Map<string, { from: string; to: string }>();
  for (const spec of specs) windows.set(`${spec.from}|${spec.to}`, { from: spec.from, to: spec.to });
  const plays: unknown[] = [];
  for (const window of windows.values()) {
    const response = await traktRequest(context, {
      method: "GET",
      target: fixedPath("/sync/history"),
      query: { start_at: window.from, end_at: window.to, page: 1, limit: 100 },
    });
    if ((response.pagination?.pageCount ?? 1) > 1) refuse("More than 100 plays fall in the watch-time window, so the added plays cannot be singled out.");
    if (Array.isArray(response.data)) plays.push(...response.data);
  }
  const groups = new Map<string, { spec: PlaySpec; count: number }>();
  for (const spec of specs) {
    const group = groups.get(specKey(spec));
    if (group === undefined) groups.set(specKey(spec), { spec, count: 1 });
    else group.count += 1;
  }
  const ids = new Set<number>();
  for (const { spec, count } of groups.values()) {
    const matches = plays.filter((play) => playMatches(spec, play));
    const label = spec.type === "movie" || "ids" in spec ? `${spec.type} ${JSON.stringify(spec.ids)}` : `episode S${spec.season}E${spec.number} of show ${JSON.stringify(spec.show)}`;
    if (matches.length < count) refuse(`The play of ${label} added by this call is no longer in your history (already removed?).`);
    if (matches.length > count) {
      refuse(`Your history has ${matches.length} plays of ${label} near that watch time, so the one this call added cannot be told apart. Use history.get and history.remove with historyIds instead.`);
    }
    for (const play of matches) {
      const id = (play as { id?: unknown }).id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || ids.has(id)) refuse(`Trakt returned an unusable history ID for ${label}.`);
      ids.add(id as number);
    }
  }
  return [...ids];
}

// ── Prepare each action ────────────────────────────────────────────────────

async function prepare(context: JournalContext, entry: LogEntry): Promise<PreparedUndo> {
  const payload = entry.undo_payload;
  switch (entry.undo_action) {
    case "watchlist.remove": {
      const body = storedBody(payload, SYNC_BUCKETS);
      return {
        description: `Remove ${countItems(body)} item(s) from your watchlist.`,
        request: { method: "POST", target: fixedPath("/sync/watchlist/remove"), body },
        counts: { key: "deleted", expected: countItems(body) },
      };
    }
    case "watchlist.add": {
      const body = storedBody(payload, SYNC_BUCKETS);
      return {
        description: `Add ${countItems(body)} item(s) back to your watchlist.`,
        request: { method: "POST", target: fixedPath("/sync/watchlist"), body },
        counts: { key: "added", expected: countItems(body) },
      };
    }
    case "ratings.remove": {
      const body = storedBody(payload, SYNC_BUCKETS);
      return {
        description: `Remove your rating from ${countItems(body)} item(s).`,
        request: { method: "POST", target: fixedPath("/sync/ratings/remove"), body },
        counts: { key: "deleted", expected: countItems(body) },
      };
    }
    case "lists.removeItems": {
      const list = storedList(payload);
      const body = storedBody(payload, SYNC_BUCKETS);
      return {
        description: `Remove ${countItems(body)} item(s) from list ${list}.`,
        request: { method: "POST", target: traktPath`/users/me/lists/${list}/items/remove`, body },
        counts: { key: "deleted", expected: countItems(body) },
      };
    }
    case "lists.addItems": {
      const list = storedList(payload);
      const body = storedBody(payload, SYNC_BUCKETS);
      return {
        description: `Add ${countItems(body)} item(s) back to list ${list}.`,
        request: { method: "POST", target: traktPath`/users/me/lists/${list}/items`, body },
        counts: { key: "added", expected: countItems(body) },
      };
    }
    case "lists.delete": {
      const list = storedList(payload);
      const current = await traktRequest(context, { method: "GET", target: traktPath`/users/me/lists/${list}` });
      const items = isRecord(current.data) ? current.data.item_count : undefined;
      if (typeof items !== "number") refuse(`Trakt did not report how many items list ${list} has, so it is not deleted.`);
      if ((items as number) > 0) refuse(`List ${list} now has ${String(items)} item(s); deleting it would lose them. Remove them first or delete the list in Trakt.`);
      return { description: `Delete the empty list ${list}.`, request: { method: "DELETE", target: traktPath`/users/me/lists/${list}` } };
    }
    case "recommendations.unhide": {
      const body = storedBody(payload, REC_BUCKETS);
      return {
        description: `Unhide ${countItems(body)} recommendation(s).`,
        request: { method: "POST", target: fixedPath("/users/hidden/recommendations/remove"), body },
        counts: { key: "deleted", expected: countItems(body) },
      };
    }
    case "recommendations.hide": {
      const body = storedBody(payload, REC_BUCKETS);
      return {
        description: `Hide ${countItems(body)} recommendation(s) again.`,
        request: { method: "POST", target: fixedPath("/users/hidden/recommendations"), body },
        counts: { key: "added", expected: countItems(body) },
      };
    }
    case "history.removePlays": {
      const ids = await findPlays(context, storedPlays(payload));
      return {
        description: `Remove the ${ids.length} play(s) this call added (history IDs ${ids.join(", ")}).`,
        request: { method: "POST", target: fixedPath("/sync/history/remove"), body: { ids: ids.map((id) => positiveSafeInteger(id, "history id")) } },
        counts: { key: "deleted", expected: ids.length },
      };
    }
    case "checkin.cancel": {
      const type = isRecord(payload) ? payload.type : undefined;
      const trakt = isRecord(payload) ? payload.trakt : undefined;
      if ((type !== "movie" && type !== "episode") || typeof trakt !== "number") return refuse("The stored undo payload is malformed.");
      const watching = await traktRequest(context, { method: "GET", target: fixedPath("/users/me/watching") });
      const data = watching.data;
      const item = isRecord(data) ? data[type] : undefined;
      const active = isRecord(data) && data.action === "checkin" && isRecord(item) && isRecord(item.ids) && item.ids.trakt === trakt;
      if (!active) {
        refuse(
          "That check-in is no longer your active check-in (it finished or was replaced), and cancelling now would cancel something else. If it finished, it is a play in your history: use history.get and history.remove.",
        );
      }
      return { description: `Cancel the active check-in to ${type} ${trakt}.`, request: { method: "DELETE", target: fixedPath("/checkin") } };
    }
    default:
      return refuse("This entry has no known undo action.");
  }
}

// ── Effect ─────────────────────────────────────────────────────────────────

/** How much of the undo Trakt reported applying, compared with what was sent. */
export type UndoEffect =
  /** Every item sent changed (or a success status confirms a request without counts). */
  | "full"
  /** Some, not all, items changed. */
  | "partial"
  /** No item changed: already in that state, or not found. */
  | "no_effect"
  /** Trakt answered success but without the counts that would confirm what changed. */
  | "unconfirmed";

export interface UndoCounts {
  /** Items the undo sent. */
  readonly expected: number;
  /** Items Trakt reported adding or removing. */
  readonly changed: number;
  /** Items Trakt reported as already there (adds only). */
  readonly existing: number;
  /** Items Trakt reported as not found. */
  readonly notFound: number;
}

const sumCounts = (group: unknown): number | undefined => {
  if (!isRecord(group)) return undefined;
  let total = 0;
  for (const value of Object.values(group)) if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) total += value;
  return total;
};

const countNotFound = (group: unknown): number => {
  if (!isRecord(group)) return 0;
  return Object.values(group).reduce<number>((total, value) => total + (Array.isArray(value) ? value.length : 0), 0);
};

/** Compare Trakt's counts with what the undo sent. */
export function undoEffect(prepared: PreparedUndo, response: TraktResponse): { effect: UndoEffect; counts?: UndoCounts } {
  if (prepared.counts === undefined) return { effect: "full" };
  const data = isRecord(response.data) ? response.data : {};
  const { key, expected } = prepared.counts;
  const changed = sumCounts(data[key]);
  const counts: UndoCounts = { expected, changed: changed ?? 0, existing: sumCounts(data.existing) ?? 0, notFound: countNotFound(data.not_found) };
  if (changed === undefined) return { effect: "unconfirmed", counts };
  if (changed === 0) return { effect: "no_effect", counts };
  return { effect: changed >= expected ? "full" : "partial", counts };
}

const STATE_OF: Readonly<Record<UndoEffect, FinishedUndoState>> = {
  full: "undone",
  partial: "undo_partial",
  no_effect: "undo_no_effect",
  unconfirmed: "undo_unconfirmed",
};

/** A readable account of what Trakt reported, for anything short of a full undo. */
function effectText(effect: UndoEffect, counts: UndoCounts | undefined): string {
  if (effect === "full" || counts === undefined) return "";
  if (effect === "unconfirmed") return "Unconfirmed: Trakt answered success without saying how many items changed. ";
  const detail = [
    ...(counts.existing > 0 ? [`${counts.existing} already in place`] : []),
    ...(counts.notFound > 0 ? [`${counts.notFound} not found`] : []),
  ];
  const label = effect === "partial" ? "Partial" : "No effect";
  return `${label}: Trakt changed ${counts.changed} of ${counts.expected} item(s)${detail.length === 0 ? "" : ` (${detail.join(", ")})`}. `;
}

// ── Run ────────────────────────────────────────────────────────────────────

export interface UndoResult {
  /** True only when Trakt confirmed the whole undo (`effect: "full"`). */
  readonly undone: boolean;
  readonly effect: UndoEffect;
  /** Trakt's counts against what was sent, for undos whose answer carries counts. */
  readonly counts?: UndoCounts;
  readonly entryId: string;
  readonly description: string;
  readonly response: unknown;
  readonly auditEntryId: string;
  readonly note: string | null;
}

/** Why `historyLog.undo` would refuse this entry now, or null when it would run. */
export function refusalFor(entry: LogEntry, allowRemoval: boolean): string | null {
  if (!entry.reversible) return `Entry ${entry.id} (${entry.tool}) cannot be undone: ${entry.irreversible_reason ?? "no undo is available."}`;
  if (entry.undo_state === "undone") return `Entry ${entry.id} was already undone at ${entry.undone_at ?? "an earlier time"}.`;
  if (entry.undo_state === "undoing") return `An undo of entry ${entry.id} is running or was interrupted; check Trakt before doing anything else.`;
  if (entry.undo_state === "undo_uncertain") {
    return `An earlier undo of entry ${entry.id} got no usable answer from Trakt, so it may already be reversed. Check Trakt; it will not be sent again.`;
  }
  if (entry.undo_state !== null) {
    return `An earlier undo of entry ${entry.id} already ran at ${entry.undone_at ?? "an earlier time"} (${entry.undo_state}: ${entry.undo_summary ?? "see historyLog.get"}). It will not be sent again; check Trakt and change any remaining items with the regular tools.`;
  }
  if (entry.undo_requires_approval && !allowRemoval) {
    const note = entry.undo_note === null ? "" : ` Note: ${entry.undo_note}`;
    return `Undoing entry ${entry.id} (${entry.tool}) removes data from Trakt (${entry.undo_action}).${note} Call historyLog.undo again with allowRemoval: true; that call asks the user to approve.`;
  }
  return null;
}

/** Give a claim back without ever replacing the error being reported. Returns whether it worked. */
function tryRelease(context: JournalContext, owner: string, id: string): boolean {
  try {
    releaseUndo(context.sql, owner, id);
    return true;
  } catch {
    return false;
  }
}

const auditRequest = (id: string, request: TraktRequest) => ({
  entryId: id,
  path: request.target.path,
  ...(request.body === undefined ? {} : { body: request.body }),
});

export async function undoEntry(context: JournalContext, id: string, allowRemoval: boolean): Promise<UndoResult> {
  const owner = ownerOf(context);
  const entry = getEntry(context.sql, owner, journalNow(), id);
  const refusal = refusalFor(entry, allowRemoval);
  if (refusal !== null) refuse(refusal);

  // Prepare before claiming: a cancellation, timeout or failure here leaves nothing to give back.
  let prepared: PreparedUndo;
  try {
    prepared = await prepare(context, entry);
    assertSendable(context, prepared.request);
  } catch (error) {
    if (error instanceof UndoRefusedError || error instanceof TraktInputError) throw error;
    annotate(error, " The undo was not sent; nothing was changed.");
    throw error;
  }

  if (!reserveUndo(context.sql, owner, id)) refuse(`Entry ${id} is no longer undoable (another undo may have just run).`);

  let response: TraktResponse;
  try {
    response = await traktRequest(context, prepared.request);
  } catch (error) {
    if (requestNotSent(error) || outcomeOfError(error) === "failed") {
      // Never sent, or Trakt answered with an error status: nothing was applied, so the entry
      // stays undoable. If the claim cannot be given back the entry shows as interrupted.
      const released = tryRelease(context, owner, id);
      if (!released) annotate(error, ` Trakt applied nothing, but entry ${id} could not be released and shows as an interrupted undo.`);
      throw error;
    }
    let marked = false;
    try {
      finishUndo(context.sql, owner, journalNow(), id, "undo_uncertain", `Undo sent but got no usable answer: ${prepared.description}`, journalId(), {
        tool: "historyLog.undo",
        method: prepared.request.method,
        route: prepared.request.target.route,
        request: auditRequest(id, prepared.request),
        outcome: "uncertain",
        response: { error: error instanceof Error ? error.name : "Error" },
        undo: null,
        irreversibleReason: "Trakt gave no usable answer to this undo, so whether it applied is unknown.",
      });
      marked = true;
    } catch {
      // The entry stays `undoing`, which also blocks a second attempt.
    }
    annotate(
      error,
      marked
        ? `The undo of entry ${id} may or may not have been applied; it is marked undo_uncertain and will not be sent again. Check Trakt.`
        : `The undo of entry ${id} may or may not have been applied; the entry could not be updated and stays locked (undoing), so it will not be sent again. Check Trakt.`,
    );
    throw error;
  }

  const auditEntryId = journalId();
  const description = prepared.description;
  const { effect, counts } = undoEffect(prepared, response);
  const summary = `${effectText(effect, counts)}${description} (log entry ${auditEntryId})`;
  try {
    finishUndo(context.sql, owner, journalNow(), id, STATE_OF[effect], summary, auditEntryId, {
      tool: "historyLog.undo",
      method: prepared.request.method,
      route: prepared.request.target.route,
      request: auditRequest(id, prepared.request),
      outcome: "applied",
      response: syncSummary(response),
      undo: null,
      irreversibleReason: `This entry records an undo of entry ${id}. To redo the original change, call ${entry.tool} again.`,
    });
  } catch {
    throw new WriteLogError(
      `The undo was applied by Trakt (${summary}), but recording it failed. Entry ${id} stays reserved so it cannot be undone twice.`,
    );
  }
  return {
    undone: effect === "full",
    effect,
    ...(counts === undefined ? {} : { counts }),
    entryId: id,
    description: effect === "full" ? description : `${effectText(effect, counts)}${description}`,
    response: syncSummary(response),
    auditEntryId,
    note: entry.undo_note,
  };
}
