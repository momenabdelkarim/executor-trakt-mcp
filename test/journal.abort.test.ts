/**
 * The write log under cancellation, timeouts and pre-send failures, and the honesty of what an
 * undo reports:
 * - Executor's `ctx.sql` refuses statements once `ctx.signal` aborts (the mock does the same).
 *   A write is on record as `uncertain` before it is sent, so an aborted write stays logged; an
 *   undo prepares before it claims the entry, so an abort while preparing leaves nothing stuck.
 * - A request that was never sent (credential not connected, call already cancelled) is never
 *   logged as `uncertain` and never marks an entry `undo_uncertain`.
 * - An undo is reported as done only when Trakt's counts confirm every item changed.
 * - The caveat of a ratings.add undo shows in the write receipt and in the allowRemoval refusal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setJournalTestHooks } from "../src/journal/record.js";
import { ABORTED_SQL_MESSAGE, TestSql } from "./sqlite.js";
import { decodeOutput, emptyResponse, jsonResponse, mockContext, paginationHeaders, run, runError, type MockContext, type RecordedRequest } from "./helpers.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");

beforeEach(() => {
  let n = 0;
  setJournalTestHooks({ now: () => NOW, id: () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}` });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => setJournalTestHooks());

async function write(db: TestSql, path: string, input: unknown, response: Response): Promise<string> {
  const result = await run(path, input, mockContext({ db }).respond(response));
  expect(result.historyLog?.entryId).toEqual(expect.any(String));
  return result.historyLog!.entryId!;
}

const entryRow = (db: TestSql, id: string) => db.rows("id = ?", id)[0]!;

/** A responder that cancels the tool call while its request is in flight, as a timeout would. */
const abortInFlight =
  (mock: MockContext) =>
  (_request: RecordedRequest): Response => {
    mock.controller.abort(new DOMException("The operation was aborted.", "AbortError"));
    throw mock.controller.signal.reason;
  };

/** A credential that renders once (the pre-send check) and is gone by the time of sending. */
function credentialLostBeforeSend(mock: MockContext): void {
  let calls = 0;
  (mock.context.user.accounts.trakt as { headers: () => Record<string, string> }).headers = () =>
    (calls += 1) === 1 ? { authorization: "Bearer exsec2_test_oauth_handle" } : {};
}

describe("test SQL mirrors ctx.sql after an abort", () => {
  it("refuses statements, transactions and reads once the signal has aborted", () => {
    const db = new TestSql();
    const controller = new AbortController();
    const sql = db.bind(controller.signal);
    const reader = db.reader(controller.signal);
    expect(sql.exec("SELECT 1 AS n").one()).toEqual({ n: 1 });
    controller.abort();
    expect(() => sql.exec("SELECT 1")).toThrow(ABORTED_SQL_MESSAGE);
    expect(() => sql.transaction((tx) => tx.exec("SELECT 1"))).toThrow(ABORTED_SQL_MESSAGE);
    expect(() => reader.exec("SELECT 1")).toThrow(ABORTED_SQL_MESSAGE);
  });
});

describe("abort during a mutating write", () => {
  it("keeps the pre-inserted uncertain entry and rethrows the original abort error", async () => {
    const mock = mockContext();
    mock.respond(abortInFlight(mock));
    const error = await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(error.name).toBe("AbortError");
    expect(error.message).toBe("The operation was aborted.");
    expect(mock.requests).toHaveLength(1);
    const rows = mock.db.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool: "watchlist.add",
      outcome: "uncertain",
      reversible: 0,
      request: JSON.stringify({ path: "/sync/watchlist", body: { movies: [{ ids: { trakt: 1 } }] } }),
      irreversible_reason: expect.stringMatching(/no answer was recorded.*Check Trakt before retrying/),
    });
  });

  it("reports a write Trakt applied but whose entry could not be settled after an abort", async () => {
    const mock = mockContext();
    mock.respond(() => {
      mock.controller.abort();
      return jsonResponse({ added: { movies: 1 } }, { status: 201 });
    });
    const result = await run("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(result.data).toMatchObject({ added: { movies: 1 } });
    expect(result.historyLog).toMatchObject({ entryId: expect.any(String), reversible: false, error: expect.stringMatching(/Trakt applied this write.*stays logged as uncertain/) });
    expect(mock.db.rows()[0]).toMatchObject({ outcome: "uncertain", reversible: 0 });
  });
});

describe("pre-send failures are not uncertain", () => {
  it("does not log a write whose credential is not connected, and sends nothing", async () => {
    const mock = mockContext({ authHeaders: {} });
    const error = await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(error.message).toMatch(/OAuth account is not connected/);
    expect(mock.requests).toHaveLength(0);
    expect(mock.db.rows()).toHaveLength(0);
  });

  it("does not log a write whose call was already cancelled", async () => {
    const mock = mockContext();
    mock.controller.abort();
    await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(mock.requests).toHaveLength(0);
    expect(mock.db.rows()).toHaveLength(0);
  });

  it("settles a logged write as failed (never sent), not uncertain, when sending turns out impossible", async () => {
    const mock = mockContext();
    credentialLostBeforeSend(mock);
    await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(mock.requests).toHaveLength(0);
    expect(mock.db.rows()[0]).toMatchObject({ outcome: "failed", irreversible_reason: expect.stringMatching(/never sent to Trakt/) });
  });

  it("leaves the entry undoable when an undo's credential is not connected", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = mockContext({ db, authHeaders: {} });
    const error = await runError("historyLog.undo", { id }, mock);
    expect(error.message).toMatch(/OAuth account is not connected.*The undo was not sent; nothing was changed/);
    expect(mock.requests).toHaveLength(0);
    expect(entryRow(db, id).undo_state).toBeNull();
    expect(db.rows("tool = 'historyLog.undo'")).toHaveLength(0);
  });

  it("gives the claim back, never undo_uncertain, when the undo request could not be sent", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = mockContext({ db });
    credentialLostBeforeSend(mock);
    await runError("historyLog.undo", { id }, mock);
    expect(mock.requests).toHaveLength(0);
    expect(entryRow(db, id).undo_state).toBeNull();
    expect(db.rows("tool = 'historyLog.undo'")).toHaveLength(0);
  });
});

describe("abort while an undo prepares", () => {
  it("history.add: an abort during the history lookup leaves the entry undoable and keeps the abort error", async () => {
    const db = new TestSql();
    const id = await write(db, "history.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    const mock = mockContext({ db });
    mock.respond(abortInFlight(mock));
    const error = await runError("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(error.name).toBe("AbortError");
    expect(error.message).toMatch(/^The operation was aborted\. The undo was not sent; nothing was changed\.$/);
    expect(mock.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(entryRow(db, id).undo_state).toBeNull();

    // A later call can still undo it.
    const play = { id: 501, watched_at: "2026-12-17T12:00:00.000Z", action: "watch", type: "movie", movie: { ids: { trakt: 1 } } };
    const retry = mockContext({ db }).respond(jsonResponse([play], { headers: paginationHeaders(1, 100, 1, 1) }), jsonResponse({ deleted: { movies: 1 } }));
    const result = await run("historyLog.undo", { id, allowRemoval: true }, retry);
    expect(result.data).toMatchObject({ undone: true, effect: "full" });
    expect(entryRow(db, id).undo_state).toBe("undone");
  });

  it("lists.create: an abort during the item-count read leaves the entry undoable", async () => {
    const db = new TestSql();
    const id = await write(db, "lists.create", { name: "Tmp" }, jsonResponse({ ids: { trakt: 77 } }, { status: 201 }));
    const mock = mockContext({ db });
    mock.respond(abortInFlight(mock));
    expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).name).toBe("AbortError");
    expect(entryRow(db, id).undo_state).toBeNull();
  });
});

describe("abort while an undo request is in flight", () => {
  it("keeps the entry locked (undoing), says so, and joins a message without a trailing period cleanly", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = mockContext({ db });
    mock.respond(() => {
      mock.controller.abort(new DOMException("This operation was aborted", "AbortError"));
      throw mock.controller.signal.reason;
    });
    const error = await runError("historyLog.undo", { id }, mock);
    expect(error.name).toBe("AbortError");
    expect(error.message).toBe(
      `This operation was aborted. The undo of entry ${id} may or may not have been applied; the entry could not be updated and stays locked (undoing), so it will not be sent again. Check Trakt.`,
    );
    expect(error.message).not.toMatch(/marked undo_uncertain/);
    expect(entryRow(db, id).undo_state).toBe("undoing");
    expect((await runError("historyLog.undo", { id }, mockContext({ db }))).message).toMatch(/running or was interrupted/);
  });
});

describe("what an undo reports", () => {
  it("no effect: Trakt removed nothing (item not found), so it is not reported as undone", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    const mock = mockContext({ db }).respond(jsonResponse({ deleted: { movies: 0, shows: 0 }, not_found: { movies: [{ ids: { trakt: 1 } }] } }));
    const result = await run("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(result.data).toMatchObject({
      undone: false,
      effect: "no_effect",
      counts: { expected: 1, changed: 0, existing: 0, notFound: 1 },
      description: "No effect: Trakt changed 0 of 1 item(s) (1 not found). Remove 1 item(s) from your watchlist.",
    });
    expect(entryRow(db, id)).toMatchObject({ undo_state: "undo_no_effect", undo_summary: expect.stringMatching(/^No effect: Trakt changed 0 of 1 item\(s\) \(1 not found\)\./) });

    const listed = await run("historyLog.list", {}, mockContext({ db }));
    expect(listed.data).toEqual(expect.arrayContaining([expect.objectContaining({ id, undo_state: "undo_no_effect", can_undo: false })]));
    const again = mockContext({ db });
    expect((await runError("historyLog.undo", { id, allowRemoval: true }, again)).message).toMatch(/already ran .*undo_no_effect.*will not be sent again/);
    expect(again.requests).toHaveLength(0);
  });

  it("partial: some items were already back, so only part of the undo changed anything", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }, { ids: { trakt: 2 } }] }, jsonResponse({ deleted: { movies: 2 } }));
    const mock = mockContext({ db }).respond(jsonResponse({ added: { movies: 1 }, existing: { movies: 1 }, not_found: { movies: [] } }, { status: 201 }));
    const result = await run("historyLog.undo", { id }, mock);
    expect(result.data).toMatchObject({ undone: false, effect: "partial", counts: { expected: 2, changed: 1, existing: 1, notFound: 0 } });
    expect(entryRow(db, id)).toMatchObject({ undo_state: "undo_partial", undo_summary: expect.stringMatching(/^Partial: Trakt changed 1 of 2 item\(s\) \(1 already in place\)\./) });
  });

  it("partial: history plays, counted against the play IDs sent", async () => {
    const db = new TestSql();
    const id = await write(db, "history.add", { movies: [{ ids: { trakt: 1 } }, { ids: { trakt: 2 } }] }, jsonResponse({ added: { movies: 2 } }, { status: 201 }));
    const plays = [1, 2].map((trakt) => ({ id: 500 + trakt, watched_at: "2026-12-17T12:00:00.000Z", type: "movie", movie: { ids: { trakt } } }));
    const mock = mockContext({ db }).respond(jsonResponse(plays), jsonResponse({ deleted: { movies: 1, episodes: 0 }, not_found: { ids: [502] } }));
    const result = await run("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(result.data).toMatchObject({ undone: false, effect: "partial", counts: { expected: 2, changed: 1, notFound: 1 } });
  });

  it("unconfirmed: a success without counts is not reported as undone", async () => {
    const db = new TestSql();
    const id = await write(db, "recommendations.unhide", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = mockContext({ db }).respond(emptyResponse(204));
    const result = await run("historyLog.undo", { id }, mock);
    expect(result.data).toMatchObject({ undone: false, effect: "unconfirmed" });
    expect(entryRow(db, id).undo_state).toBe("undo_unconfirmed");
  });

  it("full: counts that match, or a success status on a request without counts", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const result = await run("historyLog.undo", { id }, mockContext({ db }).respond(jsonResponse({ added: { movies: 1 } }, { status: 201 })));
    expect(result.data).toMatchObject({ undone: true, effect: "full", counts: { expected: 1, changed: 1 } });
    expect((result.data as { description: string }).description).toBe("Add 1 item(s) back to your watchlist.");

    const list = await write(db, "lists.create", { name: "Tmp" }, jsonResponse({ ids: { trakt: 77 } }, { status: 201 }));
    const deleted = await run("historyLog.undo", { id: list, allowRemoval: true }, mockContext({ db }).respond(jsonResponse({ item_count: 0 }), emptyResponse(204)));
    expect(deleted.data).toMatchObject({ undone: true, effect: "full" });
    expect(deleted.data).not.toHaveProperty("counts");
  });
});

describe("the ratings.add caveat is shown before it matters", () => {
  it("appears in the write receipt and in the allowRemoval refusal", async () => {
    const db = new TestSql();
    const written = await run("ratings.add", { movies: [{ ids: { trakt: 1 }, rating: 8 }] }, mockContext({ db }).respond(jsonResponse({ added: { movies: 1 } }, { status: 201 })));
    expect(written.historyLog).toMatchObject({ reversible: true, undoRequiresApproval: true, undoNote: expect.stringMatching(/earlier rating value is not restored/) });

    const mock = mockContext({ db });
    const refusal = await runError("historyLog.undo", { id: written.historyLog!.entryId! }, mock);
    expect(refusal.message).toMatch(/removes data from Trakt \(ratings.remove\)\. Note: Undo removes the ratings this call set.*earlier rating value is not restored.*\. Call historyLog.undo again with allowRemoval: true/);
    expect(mock.requests).toHaveLength(0);
  });

  it("survives Executor's output-schema decoding, which drops undeclared fields", () => {
    const decoded = decodeOutput("ratings.add", {
      data: { added: { movies: 1 } },
      historyLog: { entryId: "e1", reversible: true, undoRequiresApproval: true, undoNote: "caveat", notDeclared: 1 },
      notDeclared: true,
    });
    expect(decoded).toEqual({ data: { added: { movies: 1 } }, historyLog: { entryId: "e1", reversible: true, undoRequiresApproval: true, undoNote: "caveat" } });
  });

  it("is left out of receipts for writes whose undo has no caveat", async () => {
    const result = await run("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mockContext().respond(jsonResponse({ added: { movies: 1 } }, { status: 201 })));
    expect(result.historyLog).not.toHaveProperty("undoNote");
  });
});
