/**
 * The HTTP client: required headers and credential placement, URL safety, pagination metadata,
 * 429 handling (GET may retry once, POST/DELETE never), and error-status mapping.
 */
import { ProviderError } from "apps";
import { describe, expect, it } from "vitest";
import { TraktApiError, TraktRateLimitedError } from "../src/errors.js";
import {
  buildUrl,
  parseRateLimitBucket,
  parseRetryAfter,
  readPagination,
  traktHeaders,
  traktRequest,
} from "../src/http.js";
import { traktPath } from "../src/validation.js";
import {
  FAKE_CLIENT_ID_HANDLE,
  FAKE_TOKEN_HANDLE,
  emptyResponse,
  jsonResponse,
  mockContext,
  paginationHeaders,
  run,
  runError,
} from "./helpers.js";

const path = (value: string) => ({ path: value, route: value });

describe("headers", () => {
  it("sends trakt-api-version 2, trakt-api-key, Bearer authorization and a User-Agent on every request", async () => {
    const mock = mockContext().respond(jsonResponse([]));
    await run("movies.trending", {}, mock);
    expect(mock.only.headers).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "executor-trakt-mcp/0.1.0",
      "trakt-api-version": "2",
      "trakt-api-key": FAKE_CLIENT_ID_HANDLE,
      authorization: `Bearer ${FAKE_TOKEN_HANDLE}`,
    });
  });

  it("sends the same headers on writes and deletes", async () => {
    const mock = mockContext().respond(jsonResponse({ added: {} }, { status: 201 }), emptyResponse(204));
    await run("watchlist.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    await run("playback.remove", { id: 7 }, mock);
    for (const request of mock.requests) {
      expect(request.headers["trakt-api-version"]).toBe("2");
      expect(request.headers["trakt-api-key"]).toBe(FAKE_CLIENT_ID_HANDLE);
      expect(request.headers.authorization).toBe(`Bearer ${FAKE_TOKEN_HANDLE}`);
    }
    expect(mock.requests.map((request) => request.method)).toEqual(["POST", "DELETE"]);
  });

  it("takes only trakt-api-key from the key account and only authorization from the OAuth account", () => {
    const { context } = mockContext({
      apiKeyHeaders: { "trakt-api-key": "exsec2_key", authorization: "Bearer exsec2_wrong", "x-extra": "1" },
      authHeaders: { authorization: "Bearer exsec2_token", "trakt-api-key": "exsec2_wrong", cookie: "a=b" },
    });
    const headers = traktHeaders(context);
    expect(headers["trakt-api-key"]).toBe("exsec2_key");
    expect(headers.authorization).toBe("Bearer exsec2_token");
    expect(headers).not.toHaveProperty("x-extra");
    expect(headers).not.toHaveProperty("cookie");
  });

  it("refuses to call Trakt when either account is not connected", async () => {
    const noKey = mockContext({ apiKeyHeaders: {} });
    expect((await runError("movies.trending", {}, noKey)).message).toMatch(/API key \(client ID\) account is not connected/);
    const noAuth = mockContext({ authHeaders: {} });
    expect((await runError("movies.trending", {}, noAuth)).message).toMatch(/OAuth account is not connected/);
    expect(noKey.requests).toHaveLength(0);
    expect(noAuth.requests).toHaveLength(0);
  });
});

describe("URLs", () => {
  it("always targets https://api.trakt.tv", () => {
    expect(buildUrl(path("/movies/trending"), { page: 1, extended: undefined })).toBe(
      "https://api.trakt.tv/movies/trending?page=1",
    );
  });

  it("refuses paths that would be normalized or leave the host", () => {
    expect(() => buildUrl(path("/movies/../users/settings"))).toThrow(/rewritten/);
    expect(() => buildUrl(path("//evil.example/x"))).toThrow(/rewritten/);
    expect(() => buildUrl(path("https://evil.example/x"))).toThrow();
    expect(() => buildUrl(path("/a b"))).toThrow(/rewritten/);
  });

  it("encodes query values as single parameters", async () => {
    const mock = mockContext().respond(jsonResponse([]));
    await run("search.query", { query: "tron & legacy=1 #2 ?x" }, mock);
    expect(mock.only.url.pathname).toBe("/search/movie,show");
    expect(mock.only.url.searchParams.get("query")).toBe("tron & legacy=1 #2 ?x");
    expect([...mock.only.url.searchParams.keys()].sort()).toEqual(["limit", "page", "query"]);
  });

  it("URL-encodes interpolated path values", () => {
    expect(traktPath`/users/${"a b/c?d#e"}/lists`.path).toBe("/users/a%20b%2Fc%3Fd%23e/lists");
  });
});

describe("pagination metadata", () => {
  it("reads X-Pagination-* headers", () => {
    expect(readPagination(new Headers(paginationHeaders(2, 10, 5, 47)))).toEqual({
      page: 2,
      limit: 10,
      pageCount: 5,
      itemCount: 47,
    });
  });

  it("returns undefined when the endpoint does not paginate or the headers are malformed", () => {
    expect(readPagination(new Headers())).toBeUndefined();
    expect(readPagination(new Headers({ "x-pagination-page": "1" }))).toBeUndefined();
    expect(readPagination(new Headers({ "x-pagination-page": "-1", "x-pagination-limit": "10" }))).toBeUndefined();
    expect(readPagination(new Headers({ "x-pagination-page": "1", "x-pagination-limit": "10", "x-pagination-item-count": "abc" }))).toEqual({
      page: 1,
      limit: 10,
    });
  });

  it("passes pagination through to tool results", async () => {
    const mock = mockContext().respond(jsonResponse([{ movie: { title: "A" } }], { headers: paginationHeaders(3, 1, 9, 9) }));
    const result = await run("movies.popular", { page: 3, limit: 1 }, mock);
    expect(result.pagination).toEqual({ page: 3, limit: 1, pageCount: 9, itemCount: 9 });
    expect(mock.only.url.search).toBe("?page=3&limit=1");
  });
});

describe("HTTP 429", () => {
  const limited = (retryAfter?: string) =>
    emptyResponse(429, {
      ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
      "x-ratelimit": JSON.stringify({ name: "AUTHED_API_POST_LIMIT", period: 1, limit: 1, remaining: 0 }),
    });

  it("parses Retry-After as seconds or an HTTP date", () => {
    expect(parseRetryAfter("3")).toBe(3);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 0)).toBe(10);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  it("parses the X-Ratelimit bucket name and ignores anything malformed", () => {
    expect(parseRateLimitBucket('{"name":"UNAUTHED_API_GET_LIMIT"}')).toBe("UNAUTHED_API_GET_LIMIT");
    expect(parseRateLimitBucket('{"name":"<script>"}')).toBeUndefined();
    expect(parseRateLimitBucket("not json")).toBeUndefined();
  });

  it("retries a GET once when Retry-After is short", async () => {
    const mock = mockContext().respond(limited("0"), jsonResponse([{ ok: true }]));
    const result = await run("movies.trending", {}, mock);
    expect(result.data).toEqual([{ ok: true }]);
    expect(mock.requests).toHaveLength(2);
  });

  it("gives up on a GET after one retry", async () => {
    const mock = mockContext().respond(limited("0"), limited("0"));
    const error = await runError("movies.trending", {}, mock);
    expect(error).toBeInstanceOf(TraktRateLimitedError);
    expect(mock.requests).toHaveLength(2);
  });

  it("does not wait out a long Retry-After on a GET", async () => {
    const mock = mockContext().respond(limited("30"));
    const error = await runError("movies.trending", {}, mock);
    expect(error).toBeInstanceOf(TraktRateLimitedError);
    expect((error as TraktRateLimitedError).retryAfterSeconds).toBe(30);
    expect(error.message).toContain("Retry after 30 s");
    expect(mock.requests).toHaveLength(1);
  });

  it("never retries a POST, even with Retry-After 0", async () => {
    const mock = mockContext().respond(limited("0"));
    const error = await runError("history.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
    expect(error).toBeInstanceOf(TraktRateLimitedError);
    expect(error.message).toContain("not retried automatically");
    expect(error.message).toContain("AUTHED_API_POST_LIMIT");
    expect(mock.requests).toHaveLength(1);
    expect(mock.pending).toBe(0);
  });

  it("never retries a DELETE", async () => {
    const mock = mockContext().respond(limited("0"), emptyResponse(204));
    const error = await runError("playback.remove", { id: 5 }, mock);
    expect(error).toBeInstanceOf(TraktRateLimitedError);
    expect(mock.requests).toHaveLength(1);
    expect(mock.pending).toBe(1);
  });

  it("never retries a check-in", async () => {
    const mock = mockContext().respond(limited("1"));
    await runError("checkin.movie", { ids: { trakt: 1 } }, mock);
    expect(mock.requests).toHaveLength(1);
  });

  it("stops waiting when the call is cancelled", async () => {
    const mock = mockContext().respond(limited("2"), jsonResponse([]));
    const pending = traktRequest(mock.context, { method: "GET", target: path("/movies/trending") });
    mock.controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    expect(mock.requests).toHaveLength(1);
  });
});

describe("error statuses", () => {
  it("maps 401 to an unauthorized ProviderError so Executor asks to reconnect", async () => {
    const mock = mockContext().respond(emptyResponse(401));
    const error = await runError("user.stats", {}, mock);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ reason: "unauthorized", status: 401 });
  });

  it("maps 403 to an API key error naming the client ID account", async () => {
    const mock = mockContext().respond(jsonResponse({}, { status: 403 }));
    const error = await runError("movies.trending", {}, mock);
    expect(error).toBeInstanceOf(TraktApiError);
    expect(error.message).toMatch(/HTTP 403/);
    expect(error.message).toMatch(/Client ID of the same Trakt app/);
  });

  it("maps 5xx to an unavailable ProviderError", async () => {
    for (const status of [500, 502, 503, 520]) {
      const mock = mockContext().respond(emptyResponse(status));
      const error = await runError("movies.trending", {}, mock);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ reason: "unavailable", status });
    }
  });

  it("maps 404 with the route template, never the raw input", async () => {
    const mock = mockContext().respond(jsonResponse({}, { status: 404 }));
    const error = await runError("movies.ratings", { id: "no-such-movie" }, mock);
    expect(error).toBeInstanceOf(TraktApiError);
    expect(error.message).toBe("Trakt found nothing at that ID, slug or list (HTTP 404). (GET /movies/{}/ratings)");
  });

  it("adds a sanitized, bounded upstream detail", async () => {
    const detail = `bad\u202Evalue\u0000 ${"x".repeat(400)}`;
    const mock = mockContext().respond(jsonResponse({ error_description: detail }, { status: 422 }));
    const error = await runError("movies.trending", {}, mock);
    expect(error.message).toContain("Trakt said: bad value");
    expect(error.message).not.toMatch(/[\u202E\u0000]/);
    expect(error.message.length).toBeLessThan(400);
  });

  it("explains a 409 check-in conflict with its expiry", async () => {
    const mock = mockContext().respond(jsonResponse({ watched_at: "2026-12-17T20:00:00.000Z", expires_at: "2026-12-17T21:30:00.000Z" }, { status: 409 }));
    const error = await runError("checkin.movie", { ids: { trakt: 1 } }, mock);
    expect(error.message).toContain("A check-in is already in progress until 2026-12-17T21:30:00.000Z.");
  });

  it("never leaks credential handles into error messages", async () => {
    for (const status of [400, 401, 403, 404, 409, 420, 429, 500]) {
      const mock = mockContext().respond(jsonResponse({ error: "nope" }, { status }));
      const error = await runError("history.add", { movies: [{ ids: { trakt: 1 } }] }, mock);
      expect(error.message).not.toContain(FAKE_TOKEN_HANDLE);
      expect(error.message).not.toContain(FAKE_CLIENT_ID_HANDLE);
    }
  });

  it("treats 204 and empty bodies as null data", async () => {
    const mock = mockContext().respond(emptyResponse(204), new Response("", { status: 200 }));
    expect((await traktRequest(mock.context, { method: "DELETE", target: path("/sync/playback/1") })).data).toBeNull();
    expect((await traktRequest(mock.context, { method: "GET", target: path("/users/me/stats") })).data).toBeNull();
  });

  it("rejects a body that is not JSON", async () => {
    const mock = mockContext().respond(new Response("<html>", { status: 200 }));
    const error = await runError("movies.trending", {}, mock);
    expect(error.message).toMatch(/not JSON/);
  });
});
