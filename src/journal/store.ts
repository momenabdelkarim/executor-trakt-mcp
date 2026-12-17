/**
 * The write log: every mutating Trakt call this app makes, kept in the app's own Executor SQLite
 * database (table `write_log`, created by `migrations/`). Executor's own activity log keeps only
 * metadata for 30 days; this keeps the request payload, a response summary and how to reverse
 * the call, so `historyLog.undo` can reverse it exactly once.
 *
 * - Entries are partitioned by the caller's Trakt OAuth account (`owner`), so one person never
 *   sees or undoes another's writes.
 * - Retention: on every insert, entries older than 90 days are deleted (all owners), and each
 *   owner keeps only their newest 500.
 * - Stored text is bounded. Request headers are never passed in, so credentials never land here.
 *
 * Every function is synchronous: `ctx.sql.transaction` callbacks must never await.
 */
import type { Sql, SqlReader, SqlTransaction, SqlValue } from "apps";
import { byteLength, cleanText } from "../sanitize.js";

/** Newest entries kept per account. */
export const LOG_MAX_ENTRIES = 500;
/** Entries older than this are deleted. */
export const LOG_MAX_AGE_DAYS = 90;
export const LOG_MAX_AGE_MS = LOG_MAX_AGE_DAYS * 24 * 60 * 60 * 1_000;

/** Upper bounds, in UTF-8 bytes, on the stored JSON columns. */
export const MAX_REQUEST_BYTES = 32_000;
export const MAX_RESPONSE_SUMMARY_BYTES = 8_000;
export const MAX_UNDO_PAYLOAD_BYTES = 32_000;
const MAX_TEXT_CHARS = 1_000;

/** What happened to the original call. */
export type Outcome =
  /** Trakt answered success. */
  | "applied"
  /** Trakt answered an error status: nothing was applied. */
  | "failed"
  /** No usable answer (network failure, cancellation, 5xx): Trakt may or may not have applied it. */
  | "uncertain";

/** Undo progress. `null` (not undone yet) is the only state from which an undo may start. */
export type UndoState =
  /** An undo is running; nothing else may start one. */
  | "undoing"
  /** Reversed: Trakt confirmed it changed every item the undo sent (or answered success to a
   *  request that has no counts, such as deleting a list or cancelling a check-in). */
  | "undone"
  /** Trakt applied the undo but reported changing only some of the items it was sent. */
  | "undo_partial"
  /** Trakt accepted the undo but reported changing none of the items (already in that state, or not found). */
  | "undo_no_effect"
  /** Trakt answered success without the counts that would confirm what changed. */
  | "undo_unconfirmed"
  /** The reversing request got no usable answer; check Trakt before doing anything else. */
  | "undo_uncertain";

/** The states a finished undo leaves (every one blocks another undo of the same entry). */
export type FinishedUndoState = Exclude<UndoState, "undoing">;

/** How `historyLog.undo` reverses an entry. */
export type UndoAction =
  | "watchlist.add"
  | "watchlist.remove"
  | "ratings.remove"
  | "history.removePlays"
  | "lists.addItems"
  | "lists.removeItems"
  | "lists.delete"
  | "recommendations.hide"
  | "recommendations.unhide"
  | "checkin.cancel";

export const UNDO_ACTIONS: readonly UndoAction[] = [
  "watchlist.add",
  "watchlist.remove",
  "ratings.remove",
  "history.removePlays",
  "lists.addItems",
  "lists.removeItems",
  "lists.delete",
  "recommendations.hide",
  "recommendations.unhide",
  "checkin.cancel",
];

/** A way to reverse a write. `destructive` undos remove data from Trakt and need approval. */
export interface UndoPlan {
  readonly action: UndoAction;
  readonly payload: unknown;
  readonly destructive: boolean;
  /** Caveats shown with the entry, such as what the undo cannot restore. */
  readonly note?: string;
}

export interface NewEntry {
  readonly tool: string;
  readonly method: string;
  readonly route: string;
  /** The request as sent: path and body. Never headers. */
  readonly request: unknown;
  readonly outcome: Outcome;
  readonly response: unknown;
  /** Exactly one of `undo` and `irreversibleReason` is set. */
  readonly undo: UndoPlan | null;
  readonly irreversibleReason: string | null;
}

export interface LogEntry {
  readonly id: string;
  readonly created_at: string;
  readonly tool: string;
  readonly method: string;
  readonly route: string;
  readonly request: unknown;
  readonly outcome: Outcome;
  readonly response_summary: unknown;
  /** The original call can be reversed by this app (whether or not it already was). */
  readonly reversible: boolean;
  readonly undo_action: UndoAction | null;
  readonly undo_payload: unknown;
  readonly undo_requires_approval: boolean;
  readonly undo_note: string | null;
  readonly irreversible_reason: string | null;
  readonly undo_state: UndoState | null;
  readonly undone_at: string | null;
  readonly undo_summary: string | null;
  /** `historyLog.undo` would accept this entry now. */
  readonly can_undo: boolean;
}

type Row = {
  id: string;
  created_at: number;
  tool: string;
  method: string;
  route: string;
  request: string | null;
  outcome: string;
  response_summary: string | null;
  reversible: number;
  undo_action: string | null;
  undo_payload: string | null;
  undo_requires_approval: number;
  undo_note: string | null;
  irreversible_reason: string | null;
  undo_state: string | null;
  undone_at: number | null;
  undo_summary: string | null;
};

const COLUMNS =
  "id, created_at, tool, method, route, request, outcome, response_summary, reversible, undo_action, undo_payload, undo_requires_approval, undo_note, irreversible_reason, undo_state, undone_at, undo_summary";

/** Thrown when the log cannot be read or written as asked. Messages never include stored data. */
export class WriteLogError extends Error {
  override name = "WriteLogError";
}

const parse = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function toEntry(row: Row): LogEntry {
  const reversible = row.reversible === 1;
  return {
    id: row.id,
    created_at: new Date(row.created_at).toISOString(),
    tool: row.tool,
    method: row.method,
    route: row.route,
    request: parse(row.request),
    outcome: row.outcome as Outcome,
    response_summary: parse(row.response_summary),
    reversible,
    undo_action: (row.undo_action as UndoAction | null) ?? null,
    undo_payload: parse(row.undo_payload),
    undo_requires_approval: row.undo_requires_approval === 1,
    undo_note: row.undo_note,
    irreversible_reason: row.irreversible_reason,
    undo_state: (row.undo_state as UndoState | null) ?? null,
    undone_at: iso(row.undone_at),
    undo_summary: row.undo_summary,
    can_undo: reversible && row.undo_state === null,
  };
}

/**
 * JSON text within `maxBytes`. Larger values are replaced by a marker holding a clipped preview,
 * so the column stays bounded and still says what it was.
 */
export function boundedJson(value: unknown, maxBytes: number): string | null {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  if (text === undefined) return null;
  if (byteLength(text) <= maxBytes) return text;
  const previewChars = Math.max(0, Math.floor(maxBytes / 8));
  return JSON.stringify({ truncated: true, bytes: byteLength(text), preview: cleanText(text, previewChars) });
}

const text = (value: string | null | undefined): string | null =>
  value === null || value === undefined ? null : cleanText(value, MAX_TEXT_CHARS);

/** Validate an entry ID: a UUID as `crypto.randomUUID()` makes. */
export function entryId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new WriteLogError("id must be a write log entry ID from historyLog.list.");
  }
  return value.toLowerCase();
}

/** What the log stores for an entry's reversibility, and what a write receipt reports. */
export interface StoredPlan {
  readonly reversible: boolean;
  readonly undoRequiresApproval: boolean;
  readonly undoNote: string | null;
  readonly irreversibleReason: string | null;
}

/**
 * The reversibility columns for an entry. An undo plan whose payload would not fit is dropped,
 * and the entry becomes irreversible, saying why.
 */
function planColumns(entry: Pick<NewEntry, "undo" | "irreversibleReason">): StoredPlan & { readonly action: UndoAction | null; readonly payload: string | null } {
  let undo = entry.undo;
  let reason = entry.irreversibleReason;
  let payload: string | null = null;
  if (undo !== null) {
    payload = JSON.stringify(undo.payload) ?? null;
    if (payload === null || byteLength(payload) > MAX_UNDO_PAYLOAD_BYTES) {
      undo = null;
      payload = null;
      reason = "The undo plan was too large to store, so this entry cannot be undone automatically.";
    }
  }
  if (undo === null && reason === null) reason = "No undo is available for this call.";
  return {
    reversible: undo !== null,
    action: undo?.action ?? null,
    payload,
    undoRequiresApproval: undo?.destructive === true,
    undoNote: text(undo?.note),
    irreversibleReason: undo === null ? text(reason) : null,
  };
}

const receipt = (plan: StoredPlan): StoredPlan => ({
  reversible: plan.reversible,
  undoRequiresApproval: plan.undoRequiresApproval,
  undoNote: plan.undoNote,
  irreversibleReason: plan.irreversibleReason,
});

/** Insert one entry and apply retention, in the caller's transaction. */
export function insertEntry(tx: SqlTransaction, owner: string, now: number, id: string, entry: NewEntry): StoredPlan {
  const plan = planColumns(entry);
  tx.exec(
    `INSERT INTO write_log (id, owner, created_at, tool, method, route, request, outcome, response_summary, reversible, undo_action, undo_payload, undo_requires_approval, undo_note, irreversible_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    owner,
    now,
    entry.tool,
    entry.method,
    entry.route,
    boundedJson(entry.request, MAX_REQUEST_BYTES),
    entry.outcome,
    boundedJson(entry.response, MAX_RESPONSE_SUMMARY_BYTES),
    plan.reversible ? 1 : 0,
    plan.action,
    plan.payload,
    plan.undoRequiresApproval ? 1 : 0,
    plan.undoNote,
    plan.irreversibleReason,
  );
  pruneEntries(tx, owner, now);
  return receipt(plan);
}

/** How a logged write ended, once Trakt answered (or failed to). */
export interface Completion {
  readonly outcome: Outcome;
  readonly response: unknown;
  readonly undo: UndoPlan | null;
  readonly irreversibleReason: string | null;
}

/**
 * Settle an entry that was recorded as `uncertain` before its request was sent: set the real
 * outcome, Trakt's answer and the undo plan. Returns null when there is no such pending entry
 * (it was pruned, or already settled).
 */
export function completeEntry(sql: Sql, owner: string, id: string, completion: Completion): StoredPlan | null {
  const plan = planColumns(completion);
  const written = sql.transaction(
    (tx) =>
      tx.exec(
        `UPDATE write_log SET outcome = ?, response_summary = ?, reversible = ?, undo_action = ?, undo_payload = ?, undo_requires_approval = ?, undo_note = ?, irreversible_reason = ?
         WHERE owner = ? AND id = ? AND outcome = 'uncertain' AND undo_state IS NULL`,
        completion.outcome,
        boundedJson(completion.response, MAX_RESPONSE_SUMMARY_BYTES),
        plan.reversible ? 1 : 0,
        plan.action,
        plan.payload,
        plan.undoRequiresApproval ? 1 : 0,
        plan.undoNote,
        plan.irreversibleReason,
        owner,
        id,
      ).rowsWritten,
  );
  return written === 1 ? receipt(plan) : null;
}

/**
 * Retention: delete every entry older than `LOG_MAX_AGE_DAYS` (any owner), then keep only this
 * owner's newest `LOG_MAX_ENTRIES`. Returns the number of rows deleted.
 */
export function pruneEntries(tx: SqlTransaction, owner: string, now: number): number {
  const aged = tx.exec(
    "DELETE FROM write_log WHERE created_at < ?",
    now - LOG_MAX_AGE_MS,
  ).rowsWritten;
  const capped = tx.exec(
    `DELETE FROM write_log WHERE owner = ? AND seq NOT IN (
       SELECT seq FROM write_log WHERE owner = ? ORDER BY seq DESC LIMIT ?
     )`,
    owner,
    owner,
    LOG_MAX_ENTRIES,
  ).rowsWritten;
  return aged + capped;
}

/** Record one entry in its own transaction. */
export function recordEntry(sql: Sql, owner: string, now: number, id: string, entry: NewEntry) {
  return sql.transaction((tx) => insertEntry(tx, owner, now, id, entry));
}

export interface ListOptions {
  readonly limit: number;
  readonly offset: number;
  readonly tool?: string | undefined;
  /** Only entries `historyLog.undo` would accept now. */
  readonly reversibleOnly?: boolean | undefined;
  /** Include entries already undone (default true). */
  readonly includeUndone?: boolean | undefined;
  /** Only entries at or after this time (epoch ms). */
  readonly since?: number | undefined;
}

/** Newest first, with the total that matched. */
export function listEntries(sql: SqlReader, owner: string, now: number, options: ListOptions): { entries: LogEntry[]; total: number } {
  const filters = ["owner = ?", "created_at >= ?"];
  const bindings: SqlValue[] = [owner, Math.max(now - LOG_MAX_AGE_MS, options.since ?? 0)];
  if (options.tool !== undefined) {
    filters.push("tool = ?");
    bindings.push(options.tool);
  }
  if (options.reversibleOnly === true) filters.push("reversible = 1 AND undo_state IS NULL");
  if (options.includeUndone === false) filters.push("(undo_state IS NULL OR undo_state <> 'undone')");
  const where = filters.join(" AND ");
  const total = Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM write_log WHERE ${where}`, ...bindings).one().n);
  const rows = sql
    .exec<Row>(`SELECT ${COLUMNS} FROM write_log WHERE ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`, ...bindings, options.limit, options.offset)
    .toArray();
  return { entries: rows.map(toEntry), total };
}

/** One entry of this owner's, or a `WriteLogError`. Entries past retention are not returned. */
export function getEntry(sql: SqlReader, owner: string, now: number, id: string): LogEntry {
  const row = sql
    .exec<Row>(`SELECT ${COLUMNS} FROM write_log WHERE owner = ? AND id = ? AND created_at >= ?`, owner, id, now - LOG_MAX_AGE_MS)
    .toArray()[0];
  if (row === undefined) throw new WriteLogError(`No write log entry ${id} for this Trakt account. Use historyLog.list to find entry IDs.`);
  return toEntry(row);
}

/**
 * Claim an entry for undo: succeeds for exactly one caller, and only while the entry is reversible
 * and not undone. Everything else (already undone, undo running, irreversible) returns false.
 */
export function reserveUndo(sql: Sql, owner: string, id: string): boolean {
  return sql.transaction(
    (tx) =>
      tx.exec(
        "UPDATE write_log SET undo_state = 'undoing' WHERE owner = ? AND id = ? AND reversible = 1 AND undo_state IS NULL",
        owner,
        id,
      ).rowsWritten === 1,
  );
}

/** Give a claimed entry back after an undo that changed nothing on Trakt. */
export function releaseUndo(sql: Sql, owner: string, id: string): void {
  sql.transaction((tx) => {
    tx.exec("UPDATE write_log SET undo_state = NULL WHERE owner = ? AND id = ? AND undo_state = 'undoing'", owner, id);
  });
}

/**
 * Finish a claimed undo: mark the original with how the undo ended (see `FinishedUndoState`) and,
 * in the same transaction, record the undo call itself as a new, irreversible entry.
 */
export function finishUndo(
  sql: Sql,
  owner: string,
  now: number,
  id: string,
  state: FinishedUndoState,
  summary: string,
  auditId: string,
  audit: NewEntry,
): void {
  sql.transaction((tx) => {
    tx.exec(
      "UPDATE write_log SET undo_state = ?, undone_at = ?, undo_summary = ? WHERE owner = ? AND id = ? AND undo_state = 'undoing'",
      state,
      now,
      text(summary),
      owner,
      id,
    );
    insertEntry(tx, owner, now, auditId, audit);
  });
}
