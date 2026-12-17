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
  "historyLog.list",
  "historyLog.get",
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

/** Approval decided per call by `allowRemoval` (see `undoApproval`). */
const UNDO_TOOLS = ["historyLog.undo"] as const;

const tools = allTools();

describe("tool registry", () => {
  it("publishes exactly 62 tools: 46 reads, 9 routine writes, 6 destructive, 1 undo", () => {
    expect(READ_TOOLS).toHaveLength(46);
    expect(ROUTINE_WRITE_TOOLS).toHaveLength(9);
    expect(DESTRUCTIVE_TOOLS).toHaveLength(6);
    expect(tools.size).toBe(62);
    expect([...tools.keys()].sort()).toEqual([...READ_TOOLS, ...ROUTINE_WRITE_TOOLS, ...DESTRUCTIVE_TOOLS, ...UNDO_TOOLS].sort());
  });

  it("groups tools into 16 titled routers", () => {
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
      "historyLog",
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
    for (const path of [...ROUTINE_WRITE_TOOLS, ...DESTRUCTIVE_TOOLS, ...UNDO_TOOLS]) expect(tools.get(path)?.kind, path).toBe("mutation");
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

  it("asks for approval on historyLog.undo exactly when allowRemoval is true", async () => {
    expect(tools.get("historyLog.undo")?.approval).toBeTypeOf("function");
    expect(await approvalOf("historyLog.undo", { id: "x" })).toBe("approved");
    expect(await approvalOf("historyLog.undo", { id: "x", allowRemoval: false })).toBe("approved");
    expect(await approvalOf("historyLog.undo", { id: "x", allowRemoval: true })).toBe("user-approval");
    expect(tools.get("historyLog.undo")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("puts user-approval (for any input) on exactly the six destructive tools", async () => {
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
      expect(tools.get(path)?.description, path).toContain("Declares user approval on every call");
      expect(tools.get(path)?.description, path).toContain("prompting approval mode");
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
  });

  it("publishes media-specific ID keys, matching Trakt's OpenAPI ids objects", () => {
    type Bucketed = { properties: Record<string, { items: { properties: { ids: { properties: object } } } }> };
    const schema = inputJsonSchema("watchlist.remove") as Bucketed;
    const keys = (bucket: string) => Object.keys(schema.properties[bucket]!.items.properties.ids.properties).sort();
    expect(keys("movies")).toEqual(["imdb", "slug", "tmdb", "trakt"]);
    expect(keys("shows")).toEqual(["imdb", "slug", "tmdb", "trakt", "tvdb"]);
    expect(keys("seasons")).toEqual(["tmdb", "trakt", "tvdb"]);
    expect(keys("episodes")).toEqual(["imdb", "tmdb", "trakt", "tvdb"]);
  });

  it("offers no people buckets on list writes", () => {
    for (const path of ["lists.addItems", "lists.removeItems"]) {
      const properties = (inputJsonSchema(path) as { properties: Record<string, unknown> }).properties;
      expect(Object.keys(properties).sort(), path).toEqual(["episodes", "list", "movies", "seasons", "shows"]);
    }
  });

  it("offers no seasons bucket on history writes, and bounds every history array", () => {
    for (const path of ["history.add", "history.remove"]) {
      const properties = (inputJsonSchema(path) as { properties: Record<string, { minItems?: number; maxItems?: number }> }).properties;
      expect(properties, path).not.toHaveProperty("seasons");
      for (const [name, property] of Object.entries(properties)) {
        expect(property.minItems, `${path}.${name}`).toBe(1);
        expect(property.maxItems, `${path}.${name}`).toBe(25);
      }
    }
  });
});

describe("social sharing wording", () => {
  it("never promises that check-ins are not shared, and points at the account's sharing settings", () => {
    const meta = rootRouter().meta as { instructions?: string };
    const texts = [meta.instructions ?? "", tools.get("checkin.movie")?.description ?? "", tools.get("checkin.episode")?.description ?? ""];
    for (const text of texts) {
      expect(text).not.toMatch(/never (?:shares|posts? to social)/i);
      expect(text).toMatch(/default sharing settings/);
    }
    expect(meta.instructions).toMatch(/turn off auto-sharing in Trakt's web settings/);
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
