/**
 * historyLog.list, historyLog.get and historyLog.undo against real tool calls: undo sends exactly
 * the reversing request once, refuses (with no request and no state change) what cannot or must
 * not be undone, needs allowRemoval for reversals that remove data, and never runs twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TraktApiError } from "../src/errors.js";
import { setJournalTestHooks } from "../src/journal/record.js";
import { TestSql } from "./sqlite.js";
import { emptyResponse, jsonResponse, mockContext, paginationHeaders, run, runError, type MockContext } from "./helpers.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");

beforeEach(() => {
  let n = 0;
  setJournalTestHooks({ now: () => NOW, id: () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}` });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => setJournalTestHooks());

/** Run a write on a shared database and return its log entry ID. */
async function write(db: TestSql, path: string, input: unknown, response: Response, accountId?: string): Promise<string> {
  const mock = mockContext({ db, ...(accountId === undefined ? {} : { accountId }) }).respond(response);
  const result = await run(path, input, mock);
  expect(result.historyLog?.entryId).toEqual(expect.any(String));
  return result.historyLog!.entryId!;
}

const undoMock = (db: TestSql, ...responses: Response[]): MockContext => mockContext({ db }).respond(...responses);
const entryRow = (db: TestSql, id: string) => db.rows("id = ?", id)[0]!;

describe("historyLog.list and historyLog.get", () => {
  it("lists newest first with undo status and filters, paged", async () => {
    const db = new TestSql();
    const added = await write(db, "watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    const deleted = await write(db, "comments.delete", { id: 5 }, emptyResponse(204));
    const mock = mockContext({ db });
    const all = await run("historyLog.list", {}, mock);
    expect(all.pagination).toEqual({ page: 1, limit: 20, pageCount: 1, itemCount: 2 });
    expect(all.data).toEqual([
      expect.objectContaining({ id: deleted, tool: "comments.delete", reversible: false, can_undo: false, irreversible_reason: expect.stringMatching(/deleted comment/) }),
      expect.objectContaining({ id: added, tool: "watchlist.add", reversible: true, can_undo: true, undo_action: "watchlist.remove", undo_requires_approval: true }),
    ]);
    expect((await run("historyLog.list", { reversibleOnly: true }, mock)).data).toEqual([expect.objectContaining({ id: added })]);
    expect((await run("historyLog.list", { tool: "comments.delete" }, mock)).data).toEqual([expect.objectContaining({ id: deleted })]);
    expect((await run("historyLog.list", { since: "2026-12-18T00:00:00Z" }, mock)).data).toEqual([]);
    const paged = await run("historyLog.list", { page: 2, limit: 1 }, mock);
    expect(paged.data).toEqual([expect.objectContaining({ id: added })]);
    expect(paged.pagination).toEqual({ page: 2, limit: 1, pageCount: 2, itemCount: 2 });
    expect(mock.requests).toHaveLength(0);
  });

  it("refuses unknown filter values at decode time", async () => {
    const mock = mockContext();
    await expect(run("historyLog.list", { tool: "users.delete" }, mock)).rejects.toThrow();
    await expect(run("historyLog.list", { limit: 101 }, mock)).rejects.toThrow();
  });

  it("gets one entry in full, with the request, payload and why it would be refused", async () => {
    const db = new TestSql();
    const id = await write(db, "lists.removeItems", { list: "55", movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const got = await run("historyLog.get", { id }, mockContext({ db }));
    expect(got.data).toMatchObject({
      id,
      tool: "lists.removeItems",
      method: "POST",
      route: "/users/me/lists/{}/items/remove",
      request: { path: "/users/me/lists/55/items/remove", body: { movies: [{ ids: { trakt: 1 } }] } },
      response_summary: { status: 200, deleted: { movies: 1 } },
      undo_action: "lists.addItems",
      undo_payload: { list: "55", body: { movies: [{ ids: { trakt: 1 } }] } },
      can_undo: true,
    });
    expect(got.data).not.toHaveProperty("undo_refusal");
  });

  it("does not show one account's entries to another", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }), "acc_alice");
    const bob = mockContext({ db, accountId: "acc_bob" });
    expect((await run("historyLog.list", {}, bob)).data).toEqual([]);
    expect((await runError("historyLog.get", { id }, bob)).message).toMatch(/No write log entry/);
    expect((await runError("historyLog.undo", { id, allowRemoval: true }, bob)).message).toMatch(/No write log entry/);
    expect(bob.requests).toHaveLength(0);
  });

  it("rejects a malformed entry ID", async () => {
    const mock = mockContext();
    await expect(run("historyLog.get", { id: "../etc" }, mock)).rejects.toThrow();
  });
});

describe("undo that restores data (no approval)", () => {
  it("watchlist.remove: re-adds exactly the removed items, once", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }], shows: [{ ids: { slug: "dark" } }] }, jsonResponse({ deleted: { movies: 1, shows: 1 } }));
    const mock = undoMock(db, jsonResponse({ added: { movies: 1, shows: 1 } }, { status: 201 }));
    const result = await run("historyLog.undo", { id }, mock);
    expect(mock.only.method).toBe("POST");
    expect(mock.only.url.pathname).toBe("/sync/watchlist");
    expect(mock.only.body).toEqual({ movies: [{ ids: { trakt: 1 } }], shows: [{ ids: { slug: "dark" } }] });
    expect(result.data).toMatchObject({ undone: true, entryId: id, description: "Add 2 item(s) back to your watchlist.", response: { added: { movies: 1, shows: 1 } } });
    const auditId = (result.data as { auditEntryId: string }).auditEntryId;
    expect(entryRow(db, id)).toMatchObject({ undo_state: "undone", undone_at: NOW, undo_summary: `Add 2 item(s) back to your watchlist. (log entry ${auditId})` });
    expect(entryRow(db, auditId)).toMatchObject({ tool: "historyLog.undo", outcome: "applied", reversible: 0, irreversible_reason: expect.stringMatching(/call watchlist.remove again/) });

    // Never twice.
    const again = undoMock(db);
    expect((await runError("historyLog.undo", { id }, again)).message).toMatch(/already undone/);
    expect(again.requests).toHaveLength(0);
  });

  it("lists.removeItems: re-adds to the same list", async () => {
    const db = new TestSql();
    const id = await write(db, "lists.removeItems", { list: "weekend", episodes: [{ ids: { trakt: 3 } }] }, jsonResponse({ deleted: { episodes: 1 } }));
    const mock = undoMock(db, jsonResponse({ added: { episodes: 1 } }, { status: 201 }));
    await run("historyLog.undo", { id }, mock);
    expect(mock.only.url.pathname).toBe("/users/me/lists/weekend/items");
    expect(mock.only.body).toEqual({ episodes: [{ ids: { trakt: 3 } }] });
  });

  it("recommendations.hide: unhides; recommendations.unhide: hides again", async () => {
    const db = new TestSql();
    const hid = await write(db, "recommendations.hide", { type: "show", id: "tt0944947" }, emptyResponse(204));
    let mock = undoMock(db, jsonResponse({ deleted: { shows: 1 } }));
    await run("historyLog.undo", { id: hid }, mock);
    expect(mock.only.url.pathname).toBe("/users/hidden/recommendations/remove");
    expect(mock.only.body).toEqual({ shows: [{ ids: { imdb: "tt0944947" } }] });

    const unhid = await write(db, "recommendations.unhide", { movies: [{ ids: { tmdb: 603 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    mock = undoMock(db, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    await run("historyLog.undo", { id: unhid }, mock);
    expect(mock.only.method).toBe("POST");
    expect(mock.only.url.pathname).toBe("/users/hidden/recommendations");
    expect(mock.only.body).toEqual({ movies: [{ ids: { tmdb: 603 } }] });
  });
});

describe("undo that removes data (allowRemoval + approval)", () => {
  it("refuses without allowRemoval, sending nothing and leaving the entry undoable", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    const mock = undoMock(db);
    const error = await runError("historyLog.undo", { id }, mock);
    expect(error.message).toMatch(/removes data from Trakt \(watchlist.remove\).*allowRemoval: true.*Nothing was changed/);
    expect(mock.requests).toHaveLength(0);
    expect(entryRow(db, id).undo_state).toBeNull();

    const allowed = undoMock(db, jsonResponse({ deleted: { movies: 1 } }));
    await run("historyLog.undo", { id, allowRemoval: true }, allowed);
    expect(allowed.only.url.pathname).toBe("/sync/watchlist/remove");
    expect(allowed.only.body).toEqual({ movies: [{ ids: { trakt: 1 } }] });
    expect(entryRow(db, id).undo_state).toBe("undone");
  });

  it("accepts allowRemoval on a restoring undo too (an approval prompt is harmless)", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = undoMock(db, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    await run("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(entryRow(db, id).undo_state).toBe("undone");
  });

  it("ratings.add: removes the ratings it set", async () => {
    const db = new TestSql();
    const id = await write(db, "ratings.add", { episodes: [{ ids: { trakt: 9 }, rating: 7 }] }, jsonResponse({ added: { episodes: 1 } }, { status: 201 }));
    const mock = undoMock(db, jsonResponse({ deleted: { episodes: 1 } }));
    const result = await run("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(mock.only.url.pathname).toBe("/sync/ratings/remove");
    expect(mock.only.body).toEqual({ episodes: [{ ids: { trakt: 9 } }] });
    expect(result.data).toMatchObject({ note: expect.stringMatching(/earlier rating value is not restored/) });
  });

  it("lists.addItems: removes exactly the added items from that list", async () => {
    const db = new TestSql();
    const id = await write(db, "lists.addItems", { list: "55", movies: [{ ids: { trakt: 1 }, notes: "n" }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    const mock = undoMock(db, jsonResponse({ deleted: { movies: 1 } }));
    await run("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(mock.only.url.pathname).toBe("/users/me/lists/55/items/remove");
    expect(mock.only.body).toEqual({ movies: [{ ids: { trakt: 1 } }] });
  });

  describe("lists.create", () => {
    const create = (db: TestSql) => write(db, "lists.create", { name: "Tmp" }, jsonResponse({ name: "Tmp", ids: { trakt: 77, slug: "tmp" } }, { status: 201 }));

    it("deletes the list when it is still empty", async () => {
      const db = new TestSql();
      const id = await create(db);
      const mock = undoMock(db, jsonResponse({ name: "Tmp", item_count: 0, ids: { trakt: 77 } }), emptyResponse(204));
      await run("historyLog.undo", { id, allowRemoval: true }, mock);
      expect(mock.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["GET /users/me/lists/77", "DELETE /users/me/lists/77"]);
      expect(entryRow(db, id).undo_state).toBe("undone");
    });

    it("refuses when the list has items now, and stays undoable", async () => {
      const db = new TestSql();
      const id = await create(db);
      const mock = undoMock(db, jsonResponse({ item_count: 3 }));
      expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).message).toMatch(/now has 3 item\(s\).*Nothing was changed/);
      expect(mock.requests.map((r) => r.method)).toEqual(["GET"]);
      expect(entryRow(db, id).undo_state).toBeNull();
    });
  });

  describe("checkin", () => {
    const checkin = (db: TestSql) => write(db, "checkin.movie", { ids: { trakt: 481 } }, jsonResponse({ id: 9, movie: { ids: { trakt: 481 } } }, { status: 201 }));

    it("cancels the check-in while it is still the active one", async () => {
      const db = new TestSql();
      const id = await checkin(db);
      const mock = undoMock(db, jsonResponse({ action: "checkin", type: "movie", movie: { ids: { trakt: 481 } } }), emptyResponse(204));
      await run("historyLog.undo", { id, allowRemoval: true }, mock);
      expect(mock.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["GET /users/me/watching", "DELETE /checkin"]);
    });

    it("refuses when nothing, or something else, is being watched", async () => {
      const db = new TestSql();
      const id = await checkin(db);
      for (const watching of [
        emptyResponse(204),
        jsonResponse({ action: "checkin", type: "movie", movie: { ids: { trakt: 1 } } }),
        jsonResponse({ action: "scrobble", type: "movie", movie: { ids: { trakt: 481 } } }),
      ]) {
        const mock = undoMock(db, watching);
        expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).message).toMatch(/no longer your active check-in/);
        expect(mock.requests).toHaveLength(1);
      }
      expect(entryRow(db, id).undo_state).toBeNull();
    });
  });

  describe("history.add", () => {
    const play = (id: number, watched: string, extra: Record<string, unknown>) => ({ id, watched_at: watched, action: "watch", ...extra });

    it("finds the added plays by item and time window and removes only those play IDs", async () => {
      const db = new TestSql();
      const id = await write(
        db,
        "history.add",
        { movies: [{ ids: { imdb: "tt0133093" } }], shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: [{ number: 1 }] }] }] },
        jsonResponse({ added: { movies: 1, episodes: 1 } }, { status: 201 }),
      );
      const history = [
        play(501, "2026-12-17T12:00:01.000Z", { type: "movie", movie: { ids: { trakt: 481, imdb: "tt0133093" } } }),
        play(502, "2026-12-17T12:00:01.000Z", { type: "episode", episode: { season: 1, number: 1, ids: { trakt: 73640 } }, show: { ids: { trakt: 1 } } }),
        // Same show, other episode: not removed.
        play(503, "2026-12-17T12:00:02.000Z", { type: "episode", episode: { season: 1, number: 2, ids: { trakt: 73641 } }, show: { ids: { trakt: 1 } } }),
      ];
      const mock = undoMock(db, jsonResponse(history, { headers: paginationHeaders(1, 100, 1, 3) }), jsonResponse({ deleted: { movies: 1, episodes: 1 } }));
      const result = await run("historyLog.undo", { id, allowRemoval: true }, mock);
      const [get, remove] = mock.requests;
      expect(get!.url.pathname).toBe("/sync/history");
      expect(Object.fromEntries(get!.url.searchParams)).toEqual({ start_at: "2026-12-17T11:59:00.000Z", end_at: "2026-12-17T12:01:00.000Z", page: "1", limit: "100" });
      expect(remove!.url.pathname).toBe("/sync/history/remove");
      expect(remove!.body).toEqual({ ids: [501, 502] });
      expect(result.data).toMatchObject({ description: "Remove the 2 play(s) this call added (history IDs 501, 502)." });
    });

    it("refuses when another play of the same item is in the window (ambiguous)", async () => {
      const db = new TestSql();
      const id = await write(db, "history.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
      const plays = [
        play(1, "2026-12-17T12:00:00.000Z", { type: "movie", movie: { ids: { trakt: 1 } } }),
        play(2, "2026-12-17T12:00:30.000Z", { type: "movie", movie: { ids: { trakt: 1 } } }),
      ];
      const mock = undoMock(db, jsonResponse(plays));
      expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).message).toMatch(/2 plays .* cannot be told apart.*Nothing was changed/);
      expect(mock.requests).toHaveLength(1);
      expect(entryRow(db, id).undo_state).toBeNull();
    });

    it("refuses when the play is gone, or the window holds more than one page", async () => {
      const db = new TestSql();
      const id = await write(db, "history.add", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
      let mock = undoMock(db, jsonResponse([]));
      expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).message).toMatch(/no longer in your history/);
      mock = undoMock(db, jsonResponse([], { headers: paginationHeaders(1, 100, 2, 150) }));
      expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).message).toMatch(/More than 100 plays/);
      expect(entryRow(db, id).undo_state).toBeNull();
    });

    it("queries one window per distinct explicit watch time", async () => {
      const db = new TestSql();
      const id = await write(
        db,
        "history.add",
        { episodes: [{ ids: { trakt: 10 }, watchedAt: "2020-01-01T00:00:00Z" }, { ids: { trakt: 11 }, watchedAt: "2021-01-01T00:00:00Z" }] },
        jsonResponse({ added: { episodes: 2 } }, { status: 201 }),
      );
      const mock = undoMock(
        db,
        jsonResponse([play(7, "2020-01-01T00:00:00.000Z", { type: "episode", episode: { ids: { trakt: 10 } }, show: { ids: {} } })]),
        jsonResponse([play(8, "2021-01-01T00:00:00.000Z", { type: "episode", episode: { ids: { trakt: 11 } }, show: { ids: {} } })]),
        jsonResponse({ deleted: { episodes: 2 } }),
      );
      await run("historyLog.undo", { id, allowRemoval: true }, mock);
      expect(mock.requests.slice(0, 2).map((r) => r.url.searchParams.get("start_at"))).toEqual(["2019-12-31T23:59:59.000Z", "2020-12-31T23:59:59.000Z"]);
      expect(mock.requests[2]!.body).toEqual({ ids: [7, 8] });
    });
  });
});

describe("refusals and failures", () => {
  it("refuses irreversible entries without any request", async () => {
    const db = new TestSql();
    for (const [path, input, response] of [
      ["comments.delete", { id: 1 }, emptyResponse(204)],
      ["playback.remove", { id: 1 }, emptyResponse(204)],
      ["ratings.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } })],
      ["history.remove", { historyIds: [1] }, jsonResponse({ deleted: { movies: 1 } })],
    ] as const) {
      const id = await write(db, path, input, response);
      const mock = undoMock(db);
      expect((await runError("historyLog.undo", { id, allowRemoval: true }, mock)).message, path).toMatch(/cannot be undone.*Nothing was changed/);
      expect(mock.requests).toHaveLength(0);
    }
  });

  it("refuses failed calls (nothing to undo)", async () => {
    const db = new TestSql();
    await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mockContext({ db }).respond(jsonResponse({}, { status: 404 })));
    const id = db.rows()[0]!.id as string;
    expect((await runError("historyLog.undo", { id, allowRemoval: true }, undoMock(db))).message).toMatch(/applied nothing/);
  });

  it("refuses an unknown entry", async () => {
    const error = await runError("historyLog.undo", { id: "00000000-0000-4000-8000-999999999999" }, mockContext());
    expect(error.message).toMatch(/No write log entry/);
  });

  it("refuses while another undo holds the entry", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    db.db.prepare("UPDATE write_log SET undo_state = 'undoing' WHERE id = ?").run(id);
    const mock = undoMock(db);
    expect((await runError("historyLog.undo", { id }, mock)).message).toMatch(/running or was interrupted/);
    expect(mock.requests).toHaveLength(0);
  });

  it("gives the entry back when Trakt refuses the undo, so it can be retried", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const limited = undoMock(db, emptyResponse(429, { "retry-after": "30" }));
    expect(await runError("historyLog.undo", { id }, limited)).toBeInstanceOf(TraktApiError);
    expect(entryRow(db, id).undo_state).toBeNull();
    const retry = undoMock(db, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    await run("historyLog.undo", { id }, retry);
    expect(entryRow(db, id).undo_state).toBe("undone");
  });

  it("gives the entry back when a read before the undo fails", async () => {
    const db = new TestSql();
    const id = await write(db, "lists.create", { name: "Tmp" }, jsonResponse({ ids: { trakt: 77 } }, { status: 201 }));
    const mock = undoMock(db, emptyResponse(503));
    const error = await runError("historyLog.undo", { id, allowRemoval: true }, mock);
    expect(error.message).toMatch(/not sent; nothing was changed/);
    expect(entryRow(db, id).undo_state).toBeNull();
  });

  it("marks an undo with no usable answer undo_uncertain and never sends it again", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = undoMock(db, emptyResponse(502));
    const error = await runError("historyLog.undo", { id }, mock);
    expect(error.message).toMatch(/may or may not have been applied.*undo_uncertain/);
    expect(entryRow(db, id)).toMatchObject({ undo_state: "undo_uncertain", undo_summary: expect.stringMatching(/no usable answer/) });
    expect(db.rows("tool = 'historyLog.undo'")[0]).toMatchObject({ outcome: "uncertain", reversible: 0 });
    const again = undoMock(db);
    expect((await runError("historyLog.undo", { id }, again)).message).toMatch(/may already be reversed/);
    expect(again.requests).toHaveLength(0);
  });

  it("never re-sends an undo whose 2xx answer could not be read", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = undoMock(db, new Response("not json", { status: 201 }));
    await runError("historyLog.undo", { id }, mock);
    expect(entryRow(db, id).undo_state).toBe("undo_uncertain");
  });

  it("refuses a tampered undo payload after re-validating it, and gives the entry back", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    db.db.prepare("UPDATE write_log SET undo_payload = ? WHERE id = ?").run(JSON.stringify({ body: { movies: [{ ids: { title: "x" } }] } }), id);
    const mock = undoMock(db);
    await runError("historyLog.undo", { id }, mock);
    expect(mock.requests).toHaveLength(0);
    expect(entryRow(db, id).undo_state).toBeNull();

    db.db.prepare("UPDATE write_log SET undo_payload = ?, undo_action = 'lists.addItems' WHERE id = ?").run(JSON.stringify({ list: "../../x", body: {} }), id);
    expect((await runError("historyLog.undo", { id }, mock)).message).toMatch(/no valid list ID/);
    expect(mock.requests).toHaveLength(0);
  });

  it("reports a successful undo whose recording failed without allowing a second undo", async () => {
    const db = new TestSql();
    const id = await write(db, "watchlist.remove", { movies: [{ ids: { trakt: 1 } }] }, jsonResponse({ deleted: { movies: 1 } }));
    const mock = undoMock(db, jsonResponse({ added: { movies: 1 } }, { status: 201 }));
    // Fail the finishing transaction: after the reserve (1 statement) and nothing else on the db.
    const original = db.transaction.bind(db);
    let calls = 0;
    db.transaction = ((work: never) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      return original(work);
    }) as typeof db.transaction;
    const error = await runError("historyLog.undo", { id }, mock);
    expect(error.message).toMatch(/applied by Trakt.*stays reserved/);
    db.transaction = original;
    expect(entryRow(db, id).undo_state).toBe("undoing");
    expect((await runError("historyLog.undo", { id }, undoMock(db))).message).toMatch(/running or was interrupted/);
  });
});
