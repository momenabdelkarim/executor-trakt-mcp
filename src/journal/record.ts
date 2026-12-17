/**
 * Send one mutating Trakt request and record it in the write log.
 *
 * 1. Pre-send checks (call not cancelled, both credentials connected, path on api.trakt.tv) run
 *    first. If they fail nothing is sent and nothing is logged, like refused input.
 * 2. The entry is inserted as `uncertain` *before* the request is sent, because once the call is
 *    cancelled or times out Executor's `ctx.sql` refuses every statement: a write that may have
 *    reached Trakt is then still on record as `uncertain`.
 * 3. When Trakt answers, the entry is settled: `applied` with its response summary and undo plan,
 *    or `failed` / `uncertain` with the error summary.
 *
 * The log is best effort: a log failure never turns a Trakt write into an error, and never masks
 * Trakt's own error. If the first insert fails the write still goes ahead, and the tool result
 * says it was not logged (`historyLog.error`).
 */
import type { Sql } from "apps";
import { TraktApiError } from "../errors.js";
import { assertSendable, requestNotSent, traktRequest, type TraktHttpContext, type TraktRequest, type TraktResponse } from "../http.js";
import { cleanText, type ToolResult } from "../sanitize.js";
import { isRecord } from "../tools/common.js";
import type { PlanResult } from "./plans.js";
import { completeEntry, recordEntry, type Outcome, type StoredPlan } from "./store.js";

/** The parts of a mutation context the log needs: SQL and the caller's Trakt account ID. */
export interface JournalContext extends TraktHttpContext {
  readonly sql: Sql;
  readonly user: TraktHttpContext["user"] & {
    readonly accounts: TraktHttpContext["user"]["accounts"] & { readonly trakt: { readonly id: string } };
  };
}

/** What a tool result reports about its log entry. */
export interface LogReceipt {
  readonly entryId?: string;
  readonly reversible?: boolean;
  readonly undoRequiresApproval?: boolean;
  readonly irreversibleReason?: string;
  /** What the undo cannot restore, when that matters (read it before undoing). */
  readonly undoNote?: string;
  /** Set when the call could not be logged; the Trakt call itself is unaffected. */
  readonly error?: string;
}

/** The log is partitioned by the caller's Trakt OAuth account, a stable Executor account ID. */
export function ownerOf(context: { readonly user: { readonly accounts: { readonly trakt: { readonly id?: unknown } } } }): string {
  const id = context.user.accounts.trakt.id;
  if (typeof id !== "string" || id === "") throw new Error("The Trakt account has no ID to partition the write log by.");
  return id;
}

/** Whether Trakt certainly did not apply a request that failed with this error. */
export function outcomeOfError(error: unknown): Outcome {
  // Thrown before the request was handed to fetch: Trakt never saw it.
  if (requestNotSent(error)) return "failed";
  // Only a 4xx answer (429 included) certainly means "not applied". A TraktApiError can also carry
  // a 2xx whose body could not be read (applied!) or a redirect: both are uncertain.
  // ProviderError: 401 means refused; 5xx means Trakt (or its edge) failed and may have applied it.
  const status = error instanceof TraktApiError ? error.status : isRecord(error) ? error.status : undefined;
  if (typeof status === "number" && status >= 400 && status < 500) return "failed";
  return "uncertain";
}

const errorSummary = (error: unknown): Record<string, unknown> => {
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  const status = isRecord(error) && typeof error.status === "number" ? error.status : undefined;
  return { error: cleanText(name, 60), message: cleanText(message, 400), ...(status === undefined ? {} : { status }) };
};

const logFailure = (error: unknown): LogReceipt => ({
  error: `This write was not recorded in the write log (${error instanceof Error ? cleanText(error.message, 200) : "unknown error"}).`,
});

export interface JournaledCall {
  /** Tool path, such as `watchlist.add`. */
  readonly tool: string;
  readonly request: TraktRequest;
  /** Reversibility, from the request and Trakt's answer. Called only after success. */
  readonly plan: (response: TraktResponse, sentAt: { readonly start: number; readonly end: number }) => PlanResult;
  /** Response fields worth keeping; defaults to the counts and `not_found` of a sync answer. */
  readonly summarize?: (response: TraktResponse) => unknown;
}

/** The counts and `not_found` lists of a sync-style answer, without anything bulky. */
export function syncSummary(response: TraktResponse): unknown {
  const data = response.data;
  if (!isRecord(data)) return { status: response.status };
  const out: Record<string, unknown> = { status: response.status };
  for (const key of ["added", "updated", "existing", "deleted", "not_found"]) if (data[key] !== undefined) out[key] = data[key];
  if (isRecord(data.list)) out.list = { item_count: data.list.item_count, updated_at: data.list.updated_at };
  return out;
}

/** A tool result with its write log receipt. */
export const withLog = (result: ToolResult, log: LogReceipt): ToolResult => ({ ...result, historyLog: log });

let clock: () => number = () => Date.now();
let newId: () => string = () => crypto.randomUUID();

/** Tests only: fix the clock and ID generator. Pass nothing to restore the defaults. */
export function setJournalTestHooks(hooks: { now?: () => number; id?: () => string } = {}): void {
  clock = hooks.now ?? (() => Date.now());
  newId = hooks.id ?? (() => crypto.randomUUID());
}

export const journalNow = (): number => clock();
export const journalId = (): string => newId();

const recordedRequest = (request: TraktRequest) => ({
  path: request.target.path,
  ...(request.body === undefined ? {} : { body: request.body }),
});

const PENDING_REASON =
  "The request was sent but no answer was recorded (the call was cancelled or timed out, or the log could not be updated), so whether Trakt applied it is unknown. Check Trakt before retrying.";

const failureReason = (error: unknown, outcome: Outcome): string =>
  requestNotSent(error)
    ? "The request was never sent to Trakt, so nothing was applied and there is nothing to undo."
    : outcome === "failed"
      ? "The call failed; Trakt applied nothing, so there is nothing to undo."
      : "Trakt gave no usable answer, so whether it applied the call is unknown. Check Trakt before retrying.";

const toReceipt = (id: string, stored: StoredPlan): LogReceipt => ({
  entryId: id,
  reversible: stored.reversible,
  ...(stored.reversible ? { undoRequiresApproval: stored.undoRequiresApproval } : {}),
  ...(stored.reversible && stored.undoNote !== null ? { undoNote: stored.undoNote } : {}),
  ...(stored.irreversibleReason === null ? {} : { irreversibleReason: stored.irreversibleReason }),
});

/**
 * Send the request, logged as described at the top of this file, and rethrow any Trakt error
 * unchanged. Request headers are never recorded.
 */
export async function journaledRequest(context: JournalContext, call: JournaledCall): Promise<{ response: TraktResponse; log: LogReceipt }> {
  // 1. Nothing is sent or logged when the request could not be sent anyway.
  assertSendable(context, call.request);
  const owner = ownerOf(context);
  const base = { tool: call.tool, method: call.request.method, route: call.request.target.route, request: recordedRequest(call.request) };

  // 2. On record as `uncertain` before anything reaches Trakt.
  const id = newId();
  const start = clock();
  let pending: LogReceipt | undefined;
  try {
    recordEntry(context.sql, owner, start, id, { ...base, outcome: "uncertain", response: null, undo: null, irreversibleReason: PENDING_REASON });
  } catch (error) {
    pending = logFailure(error);
  }

  // 3. Send, then settle the entry.
  let response: TraktResponse;
  try {
    response = await traktRequest(context, call.request);
  } catch (error) {
    if (pending === undefined) {
      const outcome = outcomeOfError(error);
      try {
        completeEntry(context.sql, owner, id, { outcome, response: errorSummary(error), undo: null, irreversibleReason: failureReason(error, outcome) });
      } catch {
        // The original error matters more than a log failure; the entry stays `uncertain`.
      }
    }
    throw error;
  }
  const end = clock();
  if (pending !== undefined) return { response, log: pending };

  let log: LogReceipt;
  try {
    let plan: PlanResult;
    try {
      plan = call.plan(response, { start, end });
    } catch {
      plan = { undo: null, reason: "The undo plan could not be worked out from Trakt's answer." };
    }
    const stored = completeEntry(context.sql, owner, id, {
      outcome: "applied",
      response: (call.summarize ?? syncSummary)(response),
      undo: plan.undo,
      irreversibleReason: plan.undo === null ? plan.reason : null,
    });
    log = stored === null ? unsettled(id, "its log entry was no longer there to update") : toReceipt(id, stored);
  } catch (error) {
    log = unsettled(id, error instanceof Error ? cleanText(error.message, 200) : "unknown error");
  }
  return { response, log };
}

/** Trakt applied the write, but its pending entry could not be updated: it stays `uncertain`. */
const unsettled = (id: string, why: string): LogReceipt => ({
  entryId: id,
  reversible: false,
  error: `Trakt applied this write, but its log entry could not be updated (${why}). It stays logged as uncertain and cannot be undone automatically.`,
});
