/**
 * Every mutating tool records its call in the write log with the exact request (never headers or
 * credentials), a response summary, and accurate reversibility. Failed calls are logged as
 * `failed` or `uncertain` and rethrown unchanged; a log failure never fails a Trakt write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TraktApiError } from "../src/errors.js";
import { setJournalTestHooks } from "../src/journal/record.js";
import { LOGGED_TOOLS } from "../src/tools/historyLog.js";
import { FAKE_CLIENT_ID_HANDLE, FAKE_TOKEN_HANDLE, allTools, emptyResponse, jsonResponse, mockContext, run, runError } from "./helpers.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");

beforeEach(() => {
  let n = 0;
  setJournalTestHooks({ now: () => NOW, id: () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}` });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => setJournalTestHooks());

type Row = Record<string, unknown>;
const json = (value: unknown) => (typeof value === "string" ? (JSON.parse(value) as unknown) : null);

/** Run a write against one canned response and return the result and its single log row. */
async function logged(path: string, input: unknown, response: Response) {
  const mock = mockContext().respond(response);
  const result = await run(path, input, mock);
  const rows = mock.db.rows();
  expect(rows).toHaveLength(1);
  const row = rows[0] as Row;
  expect(result.historyLog?.entryId).toBe(row.id);
  expect(row.tool).toBe(path);
  expect(row.owner).toBe("acc_test_trakt_oauth");
  expect(row.created_at).toBe(NOW);
  expect(row.outcome).toBe("applied");
  // Never a credential, a header name, or a handle.
  const stored = JSON.stringify(rows);
  expect(stored).not.toContain(FAKE_TOKEN_HANDLE);
  expect(stored).not.toContain(FAKE_CLIENT_ID_HANDLE);
  expect(stored).not.toMatch(/authorization|trakt-api-key|bearer/i);
  return {
    result,
    row,
    request: json(row.request),
    response: json(row.response_summary),
    payload: json(row.undo_payload),
    mock,
  };
}

const sync = (data: unknown, status = 201) => jsonResponse(data, { status });

describe("logged tools", () => {
  it("are exactly the app's mutations (plus the undo tool)", () => {
    const mutations = [...allTools()].filter(([, op]) => op.kind === "mutation").map(([path]) => path);
    expect([...LOGGED_TOOLS].sort()).toEqual(mutations.sort());
  });
});

describe("watchlist", () => {
  it("watchlist.add logs the body and an exact removal undo, approval required", async () => {
    const input = { movies: [{ ids: { trakt: 1 }, notes: "mine" }], shows: [{ ids: { slug: "dark" } }] };
    const { row, request, payload, response, result } = await logged(
      "watchlist.add",
      input,
      sync({ added: { movies: 1, shows: 1, seasons: 0, episodes: 0 }, existing: { movies: 0, shows: 0 }, not_found: { movies: [], shows: [] }, list: { updated_at: "x", item_count: 9 } }),
    );
    expect(row).toMatchObject({ method: "POST", route: "/sync/watchlist", reversible: 1, undo_action: "watchlist.remove", undo_requires_approval: 1 });
    expect(request).toEqual({ path: "/sync/watchlist", body: { movies: [{ ids: { trakt: 1 }, notes: "mine" }], shows: [{ ids: { slug: "dark" } }] } });
    expect(payload).toEqual({ body: { movies: [{ ids: { trakt: 1 } }], shows: [{ ids: { slug: "dark" } }] } });
    expect(response).toMatchObject({ status: 201, added: { movies: 1, shows: 1 }, list: { item_count: 9 } });
    expect(result.historyLog).toEqual({ entryId: row.id, reversible: true, undoRequiresApproval: true });
  });

  it("watchlist.add leaves out items Trakt did not find", async () => {
    const { payload } = await logged(
      "watchlist.add",
      { movies: [{ ids: { trakt: 1 } }, { ids: { imdb: "tt0000404" } }] },
      sync({ added: { movies: 1 }, existing: { movies: 0 }, not_found: { movies: [{ ids: { imdb: "tt0000404" } }] } }),
    );
    expect(payload).toEqual({ body: { movies: [{ ids: { trakt: 1 } }] } });
  });

  it("watchlist.add is irreversible when Trakt does not say which items were already there", async () => {
    const { row, result } = await logged(
      "watchlist.add",
      { movies: [{ ids: { trakt: 1 } }, { ids: { trakt: 2 } }] },
      sync({ added: { movies: 1 }, existing: { movies: 1 }, not_found: { movies: [] } }),
    );
    expect(row).toMatchObject({ reversible: 0, undo_action: null, undo_payload: null });
    expect(row.irreversible_reason).toMatch(/1 of 2 movies added without saying which/);
    expect(result.historyLog).toMatchObject({ reversible: false, irreversibleReason: expect.stringMatching(/without saying which/) });
  });

  it("watchlist.add that changed nothing has nothing to undo", async () => {
    const { row } = await logged("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, sync({ added: { movies: 0 }, existing: { movies: 1 } }));
    expect(row).toMatchObject({ reversible: 0, irreversible_reason: expect.stringMatching(/Nothing was added/) });
  });

  it("watchlist.remove logs a re-add undo that needs no approval", async () => {
    const { row, payload } = await logged(
      "watchlist.remove",
      { episodes: [{ ids: { tvdb: 5 } }] },
      sync({ deleted: { episodes: 1 }, not_found: { episodes: [] } }, 200),
    );
    expect(row).toMatchObject({ route: "/sync/watchlist/remove", reversible: 1, undo_action: "watchlist.add", undo_requires_approval: 0 });
    expect(row.undo_note).toMatch(/added date, rank and notes are not restored/);
    expect(payload).toEqual({ body: { episodes: [{ ids: { tvdb: 5 } }] } });
  });
});

describe("ratings", () => {
  it("ratings.add undo removes the ratings, with approval, and says an earlier value is not restored", async () => {
    const { row, request, payload } = await logged(
      "ratings.add",
      { movies: [{ ids: { trakt: 1 }, rating: 8 }] },
      sync({ added: { movies: 1, shows: 0, seasons: 0, episodes: 0 }, not_found: { movies: [] } }),
    );
    expect(request).toEqual({ path: "/sync/ratings", body: { movies: [{ ids: { trakt: 1 }, rating: 8 }] } });
    expect(row).toMatchObject({ reversible: 1, undo_action: "ratings.remove", undo_requires_approval: 1 });
    expect(row.undo_note).toMatch(/earlier rating value is not restored/);
    expect(payload).toEqual({ body: { movies: [{ ids: { trakt: 1 } }] } });
  });

  it("ratings.add with a count mismatch is irreversible", async () => {
    const { row } = await logged("ratings.add", { movies: [{ ids: { trakt: 1 }, rating: 8 }, { ids: { trakt: 2 }, rating: 9 }] }, sync({ added: { movies: 1 } }));
    expect(row.reversible).toBe(0);
  });

  it("ratings.remove is irreversible: the old values were never returned", async () => {
    const { row, request } = await logged("ratings.remove", { shows: [{ ids: { trakt: 7 } }] }, sync({ deleted: { shows: 1 } }, 200));
    expect(request).toEqual({ path: "/sync/ratings/remove", body: { shows: [{ ids: { trakt: 7 } }] } });
    expect(row).toMatchObject({ reversible: 0, irreversible_reason: expect.stringMatching(/rating values were not read/) });
  });
});

describe("history", () => {
  it("history.add without watchedAt: undo finds the plays in a window around the request", async () => {
    const { row, payload } = await logged(
      "history.add",
      { movies: [{ ids: { trakt: 1 } }], shows: [{ ids: { trakt: 9 }, seasons: [{ number: 1, episodes: [{ number: 2 }] }] }] },
      sync({ added: { movies: 1, episodes: 1 }, not_found: { movies: [], shows: [], episodes: [] } }),
    );
    expect(row).toMatchObject({ reversible: 1, undo_action: "history.removePlays", undo_requires_approval: 1 });
    expect(payload).toEqual({
      plays: [
        { type: "movie", ids: { trakt: 1 }, from: "2026-12-17T11:59:00.000Z", to: "2026-12-17T12:01:00.000Z" },
        { type: "episode", show: { trakt: 9 }, season: 1, number: 2, from: "2026-12-17T11:59:00.000Z", to: "2026-12-17T12:01:00.000Z" },
      ],
    });
  });

  it("history.add with explicit times: a 1-second window, inherited from season or show", async () => {
    const { payload } = await logged(
      "history.add",
      {
        episodes: [{ ids: { imdb: "tt0959621" }, watchedAt: "2020-01-01T10:00:00Z" }],
        shows: [{ ids: { trakt: 9 }, watchedAt: "2020-02-02T00:00:00Z", seasons: [{ number: 1, episodes: [{ number: 1 }] }] }],
      },
      sync({ added: { movies: 0, episodes: 2 }, not_found: {} }),
    );
    expect(payload).toEqual({
      plays: [
        { type: "episode", ids: { imdb: "tt0959621" }, from: "2020-01-01T09:59:59.000Z", to: "2020-01-01T10:00:01.000Z" },
        { type: "episode", show: { trakt: 9 }, season: 1, number: 1, from: "2020-02-01T23:59:59.000Z", to: "2020-02-02T00:00:01.000Z" },
      ],
    });
  });

  it('history.add with "released" is irreversible: no exact time to find the play by', async () => {
    const { row } = await logged("history.add", { movies: [{ ids: { trakt: 1 }, watchedAt: "released" }] }, sync({ added: { movies: 1, episodes: 0 } }));
    expect(row).toMatchObject({ reversible: 0, irreversible_reason: expect.stringMatching(/"released" or "unknown"/) });
  });

  it("history.add with fewer plays added than sent is irreversible", async () => {
    const { row } = await logged("history.add", { movies: [{ ids: { trakt: 1 } }, { ids: { trakt: 2 } }] }, sync({ added: { movies: 1, episodes: 0 } }));
    expect(row).toMatchObject({ reversible: 0, irreversible_reason: expect.stringMatching(/cannot be told apart/) });
  });

  it("history.remove is irreversible and logs the exact play IDs", async () => {
    const { row, request } = await logged("history.remove", { historyIds: [11, 12] }, sync({ deleted: { movies: 2, episodes: 0 }, not_found: { ids: [] } }, 200));
    expect(request).toEqual({ path: "/sync/history/remove", body: { ids: [11, 12] } });
    expect(row).toMatchObject({ reversible: 0, irreversible_reason: expect.stringMatching(/only counts/) });
  });
});

describe("lists", () => {
  it("lists.create undo deletes the new list by Trakt ID, with approval", async () => {
    const { row, request, response, payload } = await logged(
      "lists.create",
      { name: "Weekend", description: "fun" },
      sync({ name: "Weekend", privacy: "private", ids: { trakt: 55, slug: "weekend" }, user: { username: "x" } }),
    );
    expect(request).toEqual({ path: "/users/me/lists", body: { name: "Weekend", privacy: "private", description: "fun" } });
    expect(response).toEqual({ ids: { trakt: 55, slug: "weekend" }, name: "Weekend", privacy: "private" });
    expect(row).toMatchObject({ reversible: 1, undo_action: "lists.delete", undo_requires_approval: 1 });
    expect(payload).toEqual({ list: "55", name: "Weekend" });
  });

  it("lists.create without a returned ID is irreversible", async () => {
    const { row } = await logged("lists.create", { name: "x" }, sync({ name: "x" }));
    expect(row.reversible).toBe(0);
  });

  it("lists.addItems undo removes exactly the added items from that list", async () => {
    const { row, request, payload } = await logged(
      "lists.addItems",
      { list: "weekend", movies: [{ ids: { trakt: 1 } }] },
      sync({ added: { movies: 1 }, existing: { movies: 0 }, not_found: { movies: [] } }),
    );
    expect(request).toEqual({ path: "/users/me/lists/weekend/items", body: { movies: [{ ids: { trakt: 1 } }] } });
    expect(row).toMatchObject({ route: "/users/me/lists/{}/items", undo_action: "lists.removeItems", undo_requires_approval: 1 });
    expect(payload).toEqual({ list: "weekend", body: { movies: [{ ids: { trakt: 1 } }] } });
  });

  it("lists.removeItems undo re-adds them without approval", async () => {
    const { row, payload } = await logged(
      "lists.removeItems",
      { list: "55", shows: [{ ids: { tvdb: 3 } }] },
      sync({ deleted: { shows: 1 }, not_found: { shows: [] } }, 200),
    );
    expect(row).toMatchObject({ undo_action: "lists.addItems", undo_requires_approval: 0, reversible: 1 });
    expect(payload).toEqual({ list: "55", body: { shows: [{ ids: { tvdb: 3 } }] } });
  });
});

describe("recommendations", () => {
  it("recommendations.hide undo unhides by the matching ID system", async () => {
    for (const [id, ids] of [
      ["12", { trakt: 12 }],
      ["tt0133093", { imdb: "tt0133093" }],
      ["the-matrix-1999", { slug: "the-matrix-1999" }],
    ] as const) {
      const { row, payload, request } = await logged("recommendations.hide", { type: "movie", id }, emptyResponse(204));
      expect(row).toMatchObject({ method: "DELETE", route: "/recommendations/movies/{}", undo_action: "recommendations.unhide", undo_requires_approval: 0 });
      expect(request).toEqual({ path: `/recommendations/movies/${id}` });
      expect(payload).toEqual({ body: { movies: [{ ids }] } });
    }
  });

  it("recommendations.unhide undo hides them again", async () => {
    const { row, payload } = await logged(
      "recommendations.unhide",
      { shows: [{ ids: { tmdb: 1399 } }] },
      sync({ deleted: { movies: 0, shows: 1 }, not_found: { shows: [] } }, 200),
    );
    expect(row).toMatchObject({ undo_action: "recommendations.hide", undo_requires_approval: 0 });
    expect(payload).toEqual({ body: { shows: [{ ids: { tmdb: 1399 } }] } });
  });
});

describe("check-in, playback and comments", () => {
  it("checkin.movie undo cancels that check-in, with approval", async () => {
    const { row, payload, response } = await logged(
      "checkin.movie",
      { ids: { trakt: 481 } },
      sync({ id: 777, watched_at: "2026-12-17T12:00:00.000Z", sharing: { twitter: true }, movie: { title: "The Matrix", ids: { trakt: 481 } } }),
    );
    expect(row).toMatchObject({ route: "/checkin", undo_action: "checkin.cancel", undo_requires_approval: 1 });
    expect(payload).toEqual({ type: "movie", trakt: 481, checkinId: 777 });
    expect(JSON.stringify(response)).not.toContain("sharing");
  });

  it("checkin.episode undo matches by the episode's Trakt ID", async () => {
    const { payload } = await logged(
      "checkin.episode",
      { show: { trakt: 1 }, season: 1, episode: 1 },
      sync({ id: 1, episode: { season: 1, number: 1, ids: { trakt: 73640 } }, show: { ids: { trakt: 1 } } }),
    );
    expect(payload).toEqual({ type: "episode", trakt: 73640, checkinId: 1 });
  });

  it("playback.remove and comments.delete are irreversible", async () => {
    const playback = await logged("playback.remove", { id: 13 }, emptyResponse(204));
    expect(playback.row).toMatchObject({ method: "DELETE", route: "/sync/playback/{}", reversible: 0, irreversible_reason: expect.stringMatching(/playback progress/) });
    expect(playback.request).toEqual({ path: "/sync/playback/13" });
    const comment = await logged("comments.delete", { id: 99 }, emptyResponse(204));
    expect(comment.row).toMatchObject({ reversible: 0, irreversible_reason: expect.stringMatching(/deleted comment/) });
    expect(comment.response).toEqual({ status: 204 });
  });
});

describe("failures", () => {
  it("logs a refused call as failed and rethrows the original error", async () => {
    const mock = mockContext().respond(jsonResponse({ error: "not_found" }, { status: 404 }));
    const error = await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(error).toBeInstanceOf(TraktApiError);
    const [row] = mock.db.rows();
    expect(row).toMatchObject({ tool: "watchlist.add", outcome: "failed", reversible: 0, irreversible_reason: expect.stringMatching(/applied nothing/) });
    expect(json(row!.response_summary)).toMatchObject({ error: "TraktApiError", status: 404 });
  });

  it("logs a 429 as failed (Trakt applied nothing)", async () => {
    const mock = mockContext().respond(emptyResponse(429, { "retry-after": "5" }));
    await runError("ratings.add", { movies: [{ ids: { trakt: 1 }, rating: 5 }] }, mock);
    expect(mock.db.rows()[0]).toMatchObject({ outcome: "failed" });
  });

  it("logs a network failure or 5xx as uncertain", async () => {
    const mock = mockContext().respond(() => {
      throw new TypeError("fetch failed");
    });
    const error = await runError("lists.create", { name: "x" }, mock);
    expect(error.message).toBe("fetch failed");
    expect(mock.db.rows()[0]).toMatchObject({ outcome: "uncertain", irreversible_reason: expect.stringMatching(/unknown/) });

    const server = mockContext().respond(emptyResponse(502));
    await runError("history.add", { movies: [{ ids: { trakt: 1 } }] }, server);
    expect(server.db.rows()[0]).toMatchObject({ outcome: "uncertain" });
  });

  it("logs a 2xx answer that could not be read as uncertain (Trakt applied it)", async () => {
    const mock = mockContext().respond(new Response("<html>ok</html>", { status: 201 }));
    const error = await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(error).toBeInstanceOf(TraktApiError);
    expect(mock.db.rows()[0]).toMatchObject({ outcome: "uncertain", reversible: 0 });
  });

  it("does not log input that was refused before any request", async () => {
    const mock = mockContext();
    await runError("watchlist.add", {}, mock);
    expect(mock.db.rows()).toHaveLength(0);
  });

  it("never fails a successful write because logging failed, and says so", async () => {
    const mock = mockContext().respond(sync({ added: { movies: 1 } }));
    mock.db.failNext = new Error("database is locked");
    const result = await run("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(result.data).toMatchObject({ added: { movies: 1 } });
    expect(result.historyLog).toEqual({ error: "This write was not recorded in the write log (database is locked)." });
    expect(mock.db.rows()).toHaveLength(0);
  });

  it("never masks a Trakt error with a logging error", async () => {
    const mock = mockContext().respond(jsonResponse({}, { status: 422 }));
    mock.db.failNext = new Error("database is locked");
    const error = await runError("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(error).toBeInstanceOf(TraktApiError);
  });
});
