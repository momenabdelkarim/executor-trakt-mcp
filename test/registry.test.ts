/**
 * What the app publishes: the exact tool list, the approval policy per tool, annotations, the
 * absence of auth and social-sharing tools, and the root router's agent instructions.
 */
import { describe, expect, it } from "vitest";
import app from "../index.js";
import { allTools, approvalOf, inputJsonSchema, propertyNames, rootRouter } from "./helpers.js";

const READ_TOOLS = [
  "search.query",
  "search.byId",
  "movies.get",
  "movies.trending",
  "movies.popular",
  "movies.anticipated",
  "movies.boxOffice",
  "movies.ratings",
  "movies.stats",
  "movies.related",
  "shows.get",
  "shows.trending",
  "shows.popular",
  "shows.anticipated",
  "shows.ratings",
  "shows.stats",
  "shows.related",
  "shows.watchedProgress",
  "shows.collectionProgress",
  "seasons.list",
  "seasons.episodes",
  "episodes.get",
  "episodes.ratings",
  "episodes.stats",
  "watchlist.get",
  "ratings.get",
  "history.get",
  "history.watchedMovies",
  "history.watchedShows",
  "recommendations.movies",
  "recommendations.shows",
  "calendar.myShows",
  "calendar.myNewShows",
  "calendar.mySeasonPremieres",
  "calendar.myMovies",
  "lists.mine",
  "lists.items",
  "user.profile",
  "user.stats",
  "user.lastActivities",
  "playback.list",
  "comments.movie",
  "comments.show",
  "comments.episode",
] as const;

const ROUTINE_WRITE_TOOLS = [
  "checkin.movie",
  "checkin.episode",
  "watchlist.add",
  "ratings.add",
  "history.add",
  "recommendations.hide",
  "recommendations.unhide",
  "lists.create",
  "lists.addItems",
] as const;

const DESTRUCTIVE_TOOLS = [
  "watchlist.remove",
  "ratings.remove",
  "history.remove",
  "lists.removeItems",
  "playback.remove",
  "comments.delete",
] as const;

const tools = allTools();

describe("tool registry", () => {
  it("publishes exactly 59 tools: 44 reads, 9 routine writes, 6 destructive", () => {
    expect(READ_TOOLS).toHaveLength(44);
    expect(ROUTINE_WRITE_TOOLS).toHaveLength(9);
    expect(DESTRUCTIVE_TOOLS).toHaveLength(6);
    expect(tools.size).toBe(59);
    expect([...tools.keys()].sort()).toEqual([...READ_TOOLS, ...ROUTINE_WRITE_TOOLS, ...DESTRUCTIVE_TOOLS].sort());
  });

  it("groups tools into 15 titled routers", () => {
    const root = rootRouter();
    expect(Object.keys(root.children)).toEqual([
      "search",
      "movies",
      "shows",
      "seasons",
      "episodes",
      "checkin",
      "watchlist",
      "ratings",
      "history",
      "recommendations",
      "calendar",
      "lists",
      "user",
      "playback",
      "comments",
    ]);
    for (const child of Object.values(root.children)) {
      expect(child.kind).toBe("router");
      if (child.kind === "router") {
        expect(child.meta?.title).toEqual(expect.any(String));
        expect(child.meta?.description).toEqual(expect.any(String));
      }
    }
  });

  it("gives every tool a title and description", () => {
    for (const [path, op] of tools) {
      expect(op.title, path).toEqual(expect.any(String));
      expect(op.description?.length ?? 0, path).toBeGreaterThan(20);
    }
  });

  it("makes reads queries and every write a mutation", () => {
    for (const path of READ_TOOLS) expect(tools.get(path)?.kind, path).toBe("query");
    for (const path of [...ROUTINE_WRITE_TOOLS, ...DESTRUCTIVE_TOOLS]) expect(tools.get(path)?.kind, path).toBe("mutation");
  });

  it("exports a defineApp default with both user accounts", () => {
    const symbol = Object.getOwnPropertySymbols(app).find((s) => String(s) === "Symbol(apps.App)");
    expect(symbol).toBeDefined();
    const native = (app as unknown as Record<symbol, { accounts: { user: Record<string, unknown> } }>)[symbol!]!;
    expect(Object.keys(native.accounts.user).sort()).toEqual(["trakt", "traktApiKey"]);
  });
});

describe("approval policy", () => {
  it("requires user approval on every destructive tool, for any input", async () => {
    for (const path of DESTRUCTIVE_TOOLS) {
      expect(await approvalOf(path, {}), path).toBe("user-approval");
      expect(await approvalOf(path, { movies: [{ ids: { trakt: 1 } }], id: 1, list: "x" }), path).toBe("user-approval");
    }
  });

  it("runs routine writes without approval (explicit never())", async () => {
    for (const path of ROUTINE_WRITE_TOOLS) {
      expect(tools.get(path)?.approval, path).toBeTypeOf("function");
      expect(await approvalOf(path, {}), path).toBe("approved");
    }
  });

  it("declares no approval rule on reads", () => {
    for (const path of READ_TOOLS) expect(tools.get(path)?.approval, path).toBeUndefined();
  });

  it("puts user-approval on exactly the six destructive tools", async () => {
    const needingApproval: string[] = [];
    for (const path of tools.keys()) {
      if ((await approvalOf(path, {})) === "user-approval") needingApproval.push(path);
    }
    expect(needingApproval.sort()).toEqual([...DESTRUCTIVE_TOOLS].sort());
  });

  it("marks annotations consistently with the policy", () => {
    for (const path of READ_TOOLS) {
      expect(tools.get(path)?.annotations, path).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    for (const path of ROUTINE_WRITE_TOOLS) {
      expect(tools.get(path)?.annotations, path).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    for (const path of DESTRUCTIVE_TOOLS) {
      expect(tools.get(path)?.annotations, path).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(tools.get(path)?.description, path).toContain("Requires your approval on every call.");
    }
  });
});

describe("stripped features", () => {
  it("has no in-band auth tools", () => {
    for (const path of tools.keys()) {
      expect(path.toLowerCase(), path).not.toMatch(/auth|device|token|login|logout|clear/);
    }
    expect(tools.has("clear_auth")).toBe(false);
    expect(tools.has("start_device_auth")).toBe(false);
  });

  it("exposes no social sharing flag or message in any input schema", () => {
    for (const path of tools.keys()) {
      const names = propertyNames(inputJsonSchema(path));
      for (const forbidden of ["share_twitter", "share_mastodon", "share_tumblr", "sharing", "twitter", "mastodon", "tumblr", "message"]) {
        expect(names.has(forbidden), `${path} exposes ${forbidden}`).toBe(false);
      }
      expect(JSON.stringify(inputJsonSchema(path)), path).not.toMatch(/share_(twitter|mastodon|tumblr)/);
    }
  });

  it("accepts no title or year on removals, only explicit IDs", () => {
    for (const path of DESTRUCTIVE_TOOLS) {
      const names = propertyNames(inputJsonSchema(path));
      expect(names.has("title"), path).toBe(false);
      expect(names.has("year"), path).toBe(false);
      expect(names.has("query"), path).toBe(false);
    }
  });

  it("publishes ids objects that refuse extra keys and require at least one ID", () => {
    const schema = inputJsonSchema("watchlist.remove") as { properties: { movies: { items: { properties: { ids: Record<string, unknown> } } } } };
    expect(schema.properties.movies.items.properties.ids).toMatchObject({
      additionalProperties: false,
      minProperties: 1,
    });
    expect(Object.keys(schema.properties.movies.items.properties.ids.properties as object).sort()).toEqual([
      "imdb",
      "slug",
      "tmdb",
      "trakt",
      "tvdb",
    ]);
  });
});

describe("agent instructions", () => {
  it("are attached to the root router", () => {
    const meta = rootRouter().meta as { title?: string; instructions?: string };
    expect(meta.title).toBe("Trakt");
    expect(meta.instructions).toContain("Removals pause for approval");
    for (const path of DESTRUCTIVE_TOOLS) expect(meta.instructions).toContain(`\`${path}\``);
    expect(meta.instructions).toContain("<<<untrusted_user_content>>>");
    expect(meta.instructions).toContain("never titles or years");
  });
});
