/**
 * Destructive tools: each requires approval, takes explicit IDs only, validates every value in
 * code as well as in its schema, and sends exactly one request to the expected endpoint.
 */
import { describe, expect, it } from "vitest";
import { TraktApiError } from "../src/errors.js";
import { approvalOf, emptyResponse, jsonResponse, mockContext, rejectsInput, run, runError, runUndecoded } from "./helpers.js";

const REMOVALS = ["watchlist.remove", "ratings.remove", "history.remove", "lists.removeItems"] as const;
const withList = (path: string, input: Record<string, unknown>) => (path === "lists.removeItems" ? { list: "my-list", ...input } : input);

describe("sync removals", () => {
  it.each([
    ["watchlist.remove", "/sync/watchlist/remove"],
    ["ratings.remove", "/sync/ratings/remove"],
    ["history.remove", "/sync/history/remove"],
    ["lists.removeItems", "/users/me/lists/my-list/items/remove"],
  ])("%s posts explicit IDs to %s", async (path, endpoint) => {
    expect(await approvalOf(path)).toBe("user-approval");
    const mock = mockContext().respond(jsonResponse({ deleted: { movies: 1 }, not_found: { movies: [] } }, { status: 200 }));
    const result = await run(
      path,
      withList(path, { movies: [{ ids: { trakt: 481 } }], episodes: [{ ids: { imdb: "tt0959621" } }] }),
      mock,
    );
    expect(mock.only.method).toBe("POST");
    expect(mock.only.url.pathname).toBe(endpoint);
    expect(mock.only.body).toEqual({ movies: [{ ids: { trakt: 481 } }], episodes: [{ ids: { imdb: "tt0959621" } }] });
    expect(result.data).toEqual({ deleted: { movies: 1 }, not_found: { movies: [] } });
  });

  it.each(REMOVALS)("%s refuses title/year matching at the schema", (path) => {
    for (const item of [
      { title: "The Matrix", year: 1999 },
      { ids: { title: "The Matrix", year: 1999 } },
      { ids: { trakt: 481, title: "The Matrix" } },
      { ids: {} },
      { ids: { trakt: 0 } },
      { ids: { trakt: -1 } },
      { ids: { trakt: 1.5 } },
      { ids: { slug: "" } },
      { ids: { imdb: "matrix" } },
    ]) {
      expect(rejectsInput(path, withList(path, { movies: [item] })), `${path} ${JSON.stringify(item)}`).toBe(true);
    }
  });

  it.each(REMOVALS)("%s refuses title/year matching in code too, without a request", async (path) => {
    const mock = mockContext();
    expect((await runUndecoded(path, withList(path, { movies: [{ ids: { title: "The Matrix", year: 1999 } }] }), mock)).message).toMatch(
      /Titles and years are not accepted/,
    );
    expect((await runUndecoded(path, withList(path, { movies: [{ ids: {} }] }), mock)).message).toMatch(/at least one explicit ID/);
    expect((await runUndecoded(path, withList(path, { movies: [{ ids: { trakt: 2 ** 53 } }] }), mock)).message).toMatch(/positive safe integer/);
    expect((await runUndecoded(path, withList(path, { movies: [{}] }), mock)).message).toMatch(/explicit IDs/);
    expect(mock.requests).toHaveLength(0);
  });

  it.each(REMOVALS)("%s refuses an empty removal", async (path) => {
    const mock = mockContext();
    expect((await runError(path, withList(path, {}), mock)).message).toMatch(/at least one item/);
    expect((await runError(path, withList(path, { movies: [], shows: [] }), mock)).message).toMatch(/at least one item/);
    expect(mock.requests).toHaveLength(0);
  });

  it("history.remove removes single plays by history ID", async () => {
    const mock = mockContext().respond(jsonResponse({ deleted: { episodes: 2 } }, { status: 200 }));
    await run("history.remove", { historyIds: [1337, 1338] }, mock);
    expect(mock.only.body).toEqual({ ids: [1337, 1338] });
  });

  it("history.remove validates history IDs as positive safe integers", async () => {
    for (const id of [0, -1, 1.5, 2 ** 53, "1337"]) {
      expect(rejectsInput("history.remove", { historyIds: [id] }), String(id)).toBe(true);
    }
    const mock = mockContext();
    expect((await runUndecoded("history.remove", { historyIds: [1.5] }, mock)).message).toMatch(/positive safe integer/);
    expect(mock.requests).toHaveLength(0);
  });

  it("history.remove narrows a show to seasons and episodes by number", async () => {
    const mock = mockContext().respond(jsonResponse({ deleted: { episodes: 1 } }, { status: 200 }));
    await run("history.remove", { shows: [{ ids: { trakt: 1388 }, seasons: [{ number: 2, episodes: [{ number: 3 }] }] }] }, mock);
    expect(mock.only.body).toEqual({ shows: [{ ids: { trakt: 1388 }, seasons: [{ number: 2, episodes: [{ number: 3 }] }] }] });
  });

  it("lists.removeItems refuses unsafe list IDs", () => {
    for (const list of ["../../sync/history", "0", "", "my list", "a/b"]) {
      expect(rejectsInput("lists.removeItems", { list, movies: [{ ids: { trakt: 1 } }] }), list).toBe(true);
    }
  });

  it("caps a removal at 100 items", async () => {
    const mock = mockContext();
    const movies = Array.from({ length: 101 }, (_, index) => ({ ids: { trakt: index + 1 } }));
    expect((await runError("watchlist.remove", { movies }, mock)).message).toMatch(/at most 100 items/);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("playback.remove", () => {
  it("deletes one playback item by ID", async () => {
    expect(await approvalOf("playback.remove", { id: 13 })).toBe("user-approval");
    const mock = mockContext().respond(emptyResponse(204));
    const result = await run("playback.remove", { id: 13 }, mock);
    expect(mock.only.method).toBe("DELETE");
    expect(mock.only.url.href).toBe("https://api.trakt.tv/sync/playback/13");
    expect(mock.only.body).toBeUndefined();
    expect(result.data).toEqual({ removed: true, id: 13, status: 204 });
  });

  it("accepts only a positive safe integer ID", async () => {
    for (const id of [0, -1, 1.5, 2 ** 53, Number.NaN, "13", "13/../1", null]) {
      expect(rejectsInput("playback.remove", { id }), String(id)).toBe(true);
    }
    expect(rejectsInput("playback.remove", {})).toBe(true);
    const mock = mockContext();
    for (const id of [0, -1, 1.5, 2 ** 53, "13", "../1"]) {
      expect((await runUndecoded("playback.remove", { id }, mock)).message, String(id)).toMatch(/positive safe integer/);
    }
    expect(mock.requests).toHaveLength(0);
  });
});

describe("comments.delete", () => {
  it("deletes one comment by ID", async () => {
    expect(await approvalOf("comments.delete", { id: 42 })).toBe("user-approval");
    const mock = mockContext().respond(emptyResponse(204));
    const result = await run("comments.delete", { id: 42 }, mock);
    expect(mock.only.method).toBe("DELETE");
    expect(mock.only.url.href).toBe("https://api.trakt.tv/comments/42/");
    expect(result.data).toEqual({ deleted: true, id: 42, status: 204 });
  });

  it("reports someone else's comment as a refusal, not an expired sign-in", async () => {
    const mock = mockContext().respond(emptyResponse(401));
    const error = await runError("comments.delete", { id: 42 }, mock);
    expect(error).toBeInstanceOf(TraktApiError);
    expect(error.message).toMatch(/only the comment's author can delete it/);
  });

  it("explains Trakt's age-and-replies rule on 409", async () => {
    const mock = mockContext().respond(jsonResponse({}, { status: 409 }));
    const error = await runError("comments.delete", { id: 42 }, mock);
    expect(error.message).toMatch(/HTTP 409/);
    expect(error.message).toContain("(DELETE /comments/{}/)");
  });

  it("accepts only a positive safe integer ID", async () => {
    for (const id of [0, -5, 2.5, 2 ** 53, "42"]) {
      expect(rejectsInput("comments.delete", { id }), String(id)).toBe(true);
    }
    const mock = mockContext();
    expect((await runUndecoded("comments.delete", { id: -5 }, mock)).message).toMatch(/positive safe integer/);
    expect(mock.requests).toHaveLength(0);
  });
});
