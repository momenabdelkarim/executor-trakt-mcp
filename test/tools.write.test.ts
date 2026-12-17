/** Routine writes: exact request bodies, no social sharing, explicit IDs only, bounded batches. */
import { describe, expect, it } from "vitest";
import { emptyResponse, jsonResponse, mockContext, rejectsInput, run, runError, runUndecoded } from "./helpers.js";

/** Run a write tool against one canned response; return the request and the result. */
async function write(path: string, input: unknown, data: unknown = {}, status = 201) {
  const mock = mockContext().respond(status === 204 ? emptyResponse(204) : jsonResponse(data, { status }));
  const result = await run(path, input, mock);
  const request = mock.only;
  expect(request.url.origin).toBe("https://api.trakt.tv");
  return { request, result, target: `${request.url.pathname}${request.url.search}` };
}

describe("check-in", () => {
  const checkinResponse = {
    id: 3373536619,
    watched_at: "2026-12-17T20:00:00.000Z",
    sharing: { twitter: true, mastodon: true, tumblr: false },
    movie: { title: "The Matrix", year: 1999, ids: { trakt: 481 } },
  };

  it("checkin.movie posts only the movie IDs: no sharing object, no message", async () => {
    const { request, result, target } = await write("checkin.movie", { ids: { trakt: 481 } }, checkinResponse);
    expect(request.method).toBe("POST");
    expect(target).toBe("/checkin");
    expect(request.body).toEqual({ movie: { ids: { trakt: 481 } } });
    expect(result.data).toEqual({
      id: 3373536619,
      watched_at: "2026-12-17T20:00:00.000Z",
      movie: { title: "The Matrix", year: 1999, ids: { trakt: 481 } },
    });
  });

  it("drops any sharing flags or message an agent tries to pass", async () => {
    const { request } = await write(
      "checkin.movie",
      {
        ids: { trakt: 481 },
        sharing: { twitter: true, mastodon: true, tumblr: true },
        share_twitter: true,
        share_mastodon: true,
        share_tumblr: true,
        message: "Watching!",
        app_version: "1",
      },
      checkinResponse,
    );
    expect(request.body).toEqual({ movie: { ids: { trakt: 481 } } });
    expect(JSON.stringify(request.body)).not.toMatch(/shar|twitter|mastodon|tumblr|message/);
  });

  it("checkin.episode by the episode's own IDs", async () => {
    const { request } = await write("checkin.episode", { ids: { tvdb: 349232 } }, checkinResponse);
    expect(request.body).toEqual({ episode: { ids: { tvdb: 349232 } } });
  });

  it("checkin.episode by show IDs plus season and episode numbers", async () => {
    const { request } = await write("checkin.episode", { show: { slug: "breaking-bad" }, season: 1, episode: 1 }, checkinResponse);
    expect(request.body).toEqual({ show: { ids: { slug: "breaking-bad" } }, episode: { season: 1, number: 1 } });
  });

  it("checkin.episode refuses ambiguous or incomplete input without a request", async () => {
    const mock = mockContext();
    expect((await runError("checkin.episode", { ids: { trakt: 1 }, show: { trakt: 2 } }, mock)).message).toMatch(/not both/);
    expect((await runError("checkin.episode", { show: { trakt: 2 }, season: 1 }, mock)).message).toMatch(/show \+ season \+ episode/);
    expect((await runError("checkin.episode", {}, mock)).message).toMatch(/episode's ids/);
    expect(mock.requests).toHaveLength(0);
  });

  it("check-ins refuse fuzzy titles", async () => {
    expect(rejectsInput("checkin.movie", { ids: { title: "The Matrix", year: 1999 } })).toBe(true);
    expect(rejectsInput("checkin.movie", {})).toBe(true);
    const mock = mockContext();
    expect((await runUndecoded("checkin.movie", { ids: { title: "The Matrix" } }, mock)).message).toMatch(/Titles and years are not accepted/);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("watchlist.add", () => {
  it("posts items with notes by explicit IDs", async () => {
    const { request, target } = await write("watchlist.add", {
      movies: [{ ids: { imdb: "tt0133093" }, notes: "  rewatch\u200B in 4K " }],
      shows: [{ ids: { trakt: 1388 } }],
      episodes: [{ ids: { tvdb: 349232 } }],
    });
    expect(request.method).toBe("POST");
    expect(target).toBe("/sync/watchlist");
    expect(request.body).toEqual({
      movies: [{ ids: { imdb: "tt0133093" }, notes: "rewatch in 4K" }],
      shows: [{ ids: { trakt: 1388 } }],
      episodes: [{ ids: { tvdb: 349232 } }],
    });
  });

  it("refuses empty input, long notes and fuzzy items without a request", async () => {
    const mock = mockContext();
    expect((await runError("watchlist.add", {}, mock)).message).toMatch(/at least one item/);
    expect((await runError("watchlist.add", { movies: [{ ids: { trakt: 1 }, notes: "x".repeat(501) }] }, mock)).message).toMatch(/at most 500/);
    expect(rejectsInput("watchlist.add", { movies: [{ title: "The Matrix", year: 1999 }] })).toBe(true);
    expect(rejectsInput("watchlist.add", { movies: [{ ids: {} }] })).toBe(true);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("ratings.add", () => {
  it("posts ratings with rated_at", async () => {
    const { request, target } = await write("ratings.add", {
      movies: [{ ids: { trakt: 481 }, rating: 10, ratedAt: "2026-12-17T20:00:00Z" }],
      episodes: [{ ids: { trakt: 73482 }, rating: 7 }],
    });
    expect(target).toBe("/sync/ratings");
    expect(request.body).toEqual({
      movies: [{ ids: { trakt: 481 }, rating: 10, rated_at: "2026-12-17T20:00:00Z" }],
      episodes: [{ ids: { trakt: 73482 }, rating: 7 }],
    });
  });

  it("requires a rating from 1 to 10", () => {
    expect(rejectsInput("ratings.add", { movies: [{ ids: { trakt: 1 } }] })).toBe(true);
    expect(rejectsInput("ratings.add", { movies: [{ ids: { trakt: 1 }, rating: 0 }] })).toBe(true);
    expect(rejectsInput("ratings.add", { movies: [{ ids: { trakt: 1 }, rating: 11 }] })).toBe(true);
    expect(rejectsInput("ratings.add", { movies: [{ ids: { trakt: 1 }, rating: 7.5 }] })).toBe(true);
  });
});

describe("history.add", () => {
  it("posts plays with watched_at, including seasons and episodes by number", async () => {
    const { request, target } = await write("history.add", {
      movies: [{ ids: { trakt: 481 }, watchedAt: "released" }],
      shows: [
        {
          ids: { slug: "breaking-bad" },
          seasons: [{ number: 1, episodes: [{ number: 1, watchedAt: "2026-12-01T21:00:00Z" }, { number: 2 }] }],
        },
      ],
      episodes: [{ ids: { trakt: 73482 }, watchedAt: "unknown" }],
    });
    expect(request.method).toBe("POST");
    expect(target).toBe("/sync/history");
    expect(request.body).toEqual({
      movies: [{ ids: { trakt: 481 }, watched_at: "released" }],
      shows: [{ ids: { slug: "breaking-bad" }, seasons: [{ number: 1, episodes: [{ number: 1, watched_at: "2026-12-01T21:00:00Z" }, { number: 2 }] }] }],
      episodes: [{ ids: { trakt: 73482 }, watched_at: "unknown" }],
    });
  });

  it("refuses invalid watch times", () => {
    expect(rejectsInput("history.add", { movies: [{ ids: { trakt: 1 }, watchedAt: "yesterday" }] })).toBe(true);
    expect(rejectsInput("history.add", { movies: [{ ids: { trakt: 1 }, watchedAt: "2026-12-01" }] })).toBe(true);
  });

  it("caps one call at 100 items including nested episodes", async () => {
    const mock = mockContext();
    const episodes = Array.from({ length: 100 }, (_, index) => ({ number: index + 1 }));
    const error = await runError("history.add", { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes }] }] }, mock);
    expect(error.message).toMatch(/at most 100 items/);
    const movies = Array.from({ length: 101 }, (_, index) => ({ ids: { trakt: index + 1 } }));
    expect((await runError("history.add", { movies }, mock)).message).toMatch(/at most 100 items/);
    expect(mock.requests).toHaveLength(0);
  });
});

describe("recommendations.hide and recommendations.unhide", () => {
  it("hide sends DELETE to the recommendation", async () => {
    const { request, result, target } = await write("recommendations.hide", { type: "movie", id: "the-matrix-1999" }, undefined, 204);
    expect(request.method).toBe("DELETE");
    expect(target).toBe("/recommendations/movies/the-matrix-1999");
    expect(request.body).toBeUndefined();
    expect(result.data).toEqual({ hidden: true, type: "movie", id: "the-matrix-1999", status: 204 });
    expect((await write("recommendations.hide", { type: "show", id: "1388" }, undefined, 204)).target).toBe("/recommendations/shows/1388");
  });

  it("hide refuses unsafe IDs", () => {
    expect(rejectsInput("recommendations.hide", { type: "movie", id: "../../sync/history" })).toBe(true);
    expect(rejectsInput("recommendations.hide", { type: "person", id: "1" })).toBe(true);
  });

  it("unhide posts explicit IDs to the hidden-items endpoint", async () => {
    const { request, target } = await write("recommendations.unhide", { movies: [{ ids: { trakt: 481 } }], shows: [{ ids: { tvdb: 81189 } }] }, {}, 200);
    expect(request.method).toBe("POST");
    expect(target).toBe("/users/hidden/recommendations/remove");
    expect(request.body).toEqual({ movies: [{ ids: { trakt: 481 } }], shows: [{ ids: { tvdb: 81189 } }] });
  });
});

describe("lists.create and lists.addItems", () => {
  it("creates a private list by default", async () => {
    const { request, target } = await write("lists.create", { name: "  Sci-fi\u202E picks " });
    expect(request.method).toBe("POST");
    expect(target).toBe("/users/me/lists");
    expect(request.body).toEqual({ name: "Sci-fi picks", privacy: "private" });
  });

  it("passes the optional list settings", async () => {
    const { request } = await write("lists.create", {
      name: "Best",
      description: "My favourites",
      privacy: "friends",
      displayNumbers: true,
      allowComments: false,
      sortBy: "rank",
      sortHow: "desc",
    });
    expect(request.body).toEqual({
      name: "Best",
      description: "My favourites",
      privacy: "friends",
      display_numbers: true,
      allow_comments: false,
      sort_by: "rank",
      sort_how: "desc",
    });
  });

  it("refuses an empty or too-long name", async () => {
    const mock = mockContext();
    expect((await runError("lists.create", { name: " \u200B " }, mock)).message).toMatch(/must not be empty/);
    expect((await runError("lists.create", { name: "x".repeat(101) }, mock)).message).toMatch(/at most 100/);
    expect(rejectsInput("lists.create", { name: "x", privacy: "everyone" })).toBe(true);
    expect(mock.requests).toHaveLength(0);
  });

  it("adds items, including people, to a list", async () => {
    const { request, target } = await write("lists.addItems", {
      list: "sci-fi-picks",
      movies: [{ ids: { trakt: 481 }, notes: "classic" }],
      people: [{ ids: { slug: "keanu-reeves" } }],
    });
    expect(request.method).toBe("POST");
    expect(target).toBe("/users/me/lists/sci-fi-picks/items");
    expect(request.body).toEqual({ movies: [{ ids: { trakt: 481 }, notes: "classic" }], people: [{ ids: { slug: "keanu-reeves" } }] });
  });
});
