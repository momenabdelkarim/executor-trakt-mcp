/**
 * Build Trakt `/sync/*`, list-item and hidden-item request bodies from validated input. Every
 * item is identified by explicit IDs only (see `traktIds`), checked against the ID systems its
 * media type has; show items may narrow to season and episode numbers. Nested `seasons` and
 * `episodes` arrays are never empty, and batches are bounded so one call cannot touch an
 * unbounded number of items. History writes go further: a show must enumerate its episodes,
 * so one call can never add or remove a whole show or season.
 */
import { MAX_BATCH_ITEMS } from "./constants.js";
import { TraktInputError } from "./errors.js";
import {
  integerInRange,
  isoDateTime,
  positiveSafeInteger,
  traktIds,
  userText,
  watchedAt,
  type IdKind,
  type TraktIds,
} from "./validation.js";

export type Bucket = "movies" | "shows" | "seasons" | "episodes";

const ALL_BUCKETS: readonly Bucket[] = ["movies", "shows", "seasons", "episodes"];

/** The media type of the items in each bucket, for ID validation. */
const BUCKET_KIND: Readonly<Record<Bucket, IdKind>> = {
  movies: "movie",
  shows: "show",
  seasons: "season",
  episodes: "episode",
};

/** Input items as the schemas decode them. Extra fields are dropped by the schema decoder. */
export interface EpisodeNumberInput {
  readonly number: number;
  readonly watchedAt?: string | undefined;
}
export interface SeasonNumberInput {
  readonly number: number;
  readonly watchedAt?: string | undefined;
  readonly episodes?: readonly EpisodeNumberInput[] | undefined;
}
export interface ItemInput {
  readonly ids: TraktIds;
  readonly watchedAt?: string | undefined;
  readonly rating?: number | undefined;
  readonly ratedAt?: string | undefined;
  readonly notes?: string | undefined;
  readonly seasons?: readonly SeasonNumberInput[] | undefined;
}

export type BucketInput = { readonly [K in Bucket]?: readonly ItemInput[] | undefined };

/** Which optional fields an operation accepts. */
export interface ItemRules {
  readonly watchedAt?: boolean;
  readonly rating?: "required";
  readonly ratedAt?: boolean;
  readonly notes?: boolean;
  /** Show items may name seasons and episodes by number. */
  readonly showSeasons?: boolean;
  /**
   * Show items must name seasons, and every season must name episodes: a whole show or a whole
   * season is refused. Only movies and individual episodes count toward `maxItems` then.
   */
  readonly explicitEpisodes?: boolean;
  /** Most items per call (default `MAX_BATCH_ITEMS`). */
  readonly maxItems?: number;
}

type JsonBody = Record<string, unknown>;

class Counter {
  count = 0;
  constructor(
    private readonly limit: number,
    private readonly what: string,
  ) {}
  add(label: string): void {
    this.count += 1;
    if (this.count > this.limit) {
      throw new TraktInputError(`${label}: at most ${this.limit} ${this.what} per call. Split the request.`);
    }
  }
}

/** Refuse a nested array that is present but empty: it would otherwise mean "everything". */
function requireNonEmpty(value: readonly unknown[], label: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TraktInputError(`${label} must list at least one item; an empty list is not accepted.`);
  }
}

function buildSeasons(seasons: readonly SeasonNumberInput[], label: string, rules: ItemRules, counter: Counter): JsonBody[] {
  requireNonEmpty(seasons, `${label}.seasons`);
  return seasons.map((season, seasonIndex) => {
    const seasonLabel = `${label}.seasons[${seasonIndex}]`;
    if (rules.explicitEpisodes !== true) counter.add(seasonLabel);
    const out: JsonBody = { number: integerInRange(season.number, `${seasonLabel}.number`, 0, 1_000) };
    if (season.watchedAt !== undefined) {
      if (rules.watchedAt !== true) throw new TraktInputError(`${seasonLabel}.watchedAt is not accepted here.`);
      out.watched_at = watchedAt(season.watchedAt, `${seasonLabel}.watchedAt`);
    }
    if (season.episodes === undefined) {
      if (rules.explicitEpisodes === true) {
        throw new TraktInputError(
          `${seasonLabel} must list its episodes by number. A whole season is not accepted here; list each episode.`,
        );
      }
      return out;
    }
    requireNonEmpty(season.episodes, `${seasonLabel}.episodes`);
    out.episodes = season.episodes.map((episode, episodeIndex) => {
      const episodeLabel = `${seasonLabel}.episodes[${episodeIndex}]`;
      counter.add(episodeLabel);
      const item: JsonBody = { number: integerInRange(episode.number, `${episodeLabel}.number`, 0, 10_000) };
      if (episode.watchedAt !== undefined) {
        if (rules.watchedAt !== true) throw new TraktInputError(`${episodeLabel}.watchedAt is not accepted here.`);
        item.watched_at = watchedAt(episode.watchedAt, `${episodeLabel}.watchedAt`);
      }
      return item;
    });
    return out;
  });
}

function buildItem(item: ItemInput, bucket: Bucket, label: string, rules: ItemRules, counter: Counter): JsonBody {
  const container = bucket === "shows" && rules.explicitEpisodes === true;
  if (!container) counter.add(label);
  const out: JsonBody = { ids: traktIds(item.ids, `${label}.ids`, BUCKET_KIND[bucket]) };
  if (item.watchedAt !== undefined) {
    if (rules.watchedAt !== true) throw new TraktInputError(`${label}.watchedAt is not accepted here.`);
    out.watched_at = watchedAt(item.watchedAt, `${label}.watchedAt`);
  }
  if (rules.rating === "required") {
    out.rating = integerInRange(item.rating, `${label}.rating`, 1, 10);
  } else if (item.rating !== undefined) {
    throw new TraktInputError(`${label}.rating is not accepted here.`);
  }
  if (item.ratedAt !== undefined) {
    if (rules.ratedAt !== true) throw new TraktInputError(`${label}.ratedAt is not accepted here.`);
    out.rated_at = isoDateTime(item.ratedAt, `${label}.ratedAt`);
  }
  if (item.notes !== undefined) {
    if (rules.notes !== true) throw new TraktInputError(`${label}.notes is not accepted here.`);
    out.notes = userText(item.notes, `${label}.notes`, 500);
  }
  if (item.seasons !== undefined) {
    if (bucket !== "shows" || rules.showSeasons !== true) {
      throw new TraktInputError(`${label}.seasons is only accepted on show items here.`);
    }
    out.seasons = buildSeasons(item.seasons, label, rules, counter);
  } else if (container) {
    throw new TraktInputError(
      `${label} must list seasons and episodes by number. A whole show is not accepted here; list each episode.`,
    );
  }
  return out;
}

/**
 * Validate the items in each bucket and build the request body. At least one item is required and
 * at most `rules.maxItems` (default `MAX_BATCH_ITEMS`) in total. A bucket the operation does not
 * take is refused rather than ignored.
 */
export function buildSyncBody(
  input: BucketInput,
  buckets: readonly Bucket[],
  rules: ItemRules,
  options: { readonly historyIds?: readonly number[] | undefined } = {},
): JsonBody {
  const limit = rules.maxItems ?? MAX_BATCH_ITEMS;
  const counter = new Counter(
    limit,
    rules.explicitEpisodes === true ? "plays (movies, episodes and history IDs together)" : "items (including seasons and episodes)",
  );
  const given = input as Readonly<Record<string, unknown>>;
  for (const bucket of [...ALL_BUCKETS, "people"] as const) {
    const items = given[bucket];
    if (!(buckets as readonly string[]).includes(bucket) && Array.isArray(items) && items.length > 0) {
      throw new TraktInputError(`${bucket} are not accepted here. Accepted: ${buckets.join(", ")}.`);
    }
  }
  const body: JsonBody = {};
  for (const bucket of buckets) {
    const items = input[bucket];
    if (items === undefined || items.length === 0) continue;
    body[bucket] = items.map((item, index) => buildItem(item, bucket, `${bucket}[${index}]`, rules, counter));
  }
  if (options.historyIds !== undefined && options.historyIds.length > 0) {
    body.ids = options.historyIds.map((id, index) => {
      counter.add(`historyIds[${index}]`);
      return positiveSafeInteger(id, `historyIds[${index}]`);
    });
  }
  if (counter.count === 0) {
    throw new TraktInputError(`Provide at least one item in ${buckets.join(", ")}${options.historyIds === undefined ? "" : " or historyIds"}.`);
  }
  return body;
}
