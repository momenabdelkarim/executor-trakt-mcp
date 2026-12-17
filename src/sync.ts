/**
 * Build Trakt `/sync/*`, list-item and hidden-item request bodies from validated input. Every
 * item is identified by explicit IDs only (see `traktIds`); show items may narrow to season and
 * episode numbers. Batches are bounded so one call cannot touch an unbounded number of items.
 */
import { MAX_BATCH_ITEMS } from "./constants.js";
import { TraktInputError } from "./errors.js";
import { integerInRange, isoDateTime, positiveSafeInteger, traktIds, userText, watchedAt, type TraktIds } from "./validation.js";

export type Bucket = "movies" | "shows" | "seasons" | "episodes" | "people";

/** Input items as the schemas decode them. Extra fields are dropped by the schema decoder. */
export interface EpisodeNumberInput {
  readonly number: number;
  readonly watchedAt?: string;
}
export interface SeasonNumberInput {
  readonly number: number;
  readonly watchedAt?: string;
  readonly episodes?: readonly EpisodeNumberInput[];
}
export interface ItemInput {
  readonly ids: TraktIds;
  readonly watchedAt?: string;
  readonly rating?: number;
  readonly ratedAt?: string;
  readonly notes?: string;
  readonly seasons?: readonly SeasonNumberInput[];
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
}

type JsonBody = Record<string, unknown>;

class Counter {
  count = 0;
  add(label: string): void {
    this.count += 1;
    if (this.count > MAX_BATCH_ITEMS) {
      throw new TraktInputError(`${label}: at most ${MAX_BATCH_ITEMS} items (including seasons and episodes) per call. Split the request.`);
    }
  }
}

function buildSeasons(seasons: readonly SeasonNumberInput[], label: string, rules: ItemRules, counter: Counter): JsonBody[] {
  return seasons.map((season, seasonIndex) => {
    const seasonLabel = `${label}.seasons[${seasonIndex}]`;
    counter.add(seasonLabel);
    const out: JsonBody = { number: integerInRange(season.number, `${seasonLabel}.number`, 0, 1_000) };
    if (season.watchedAt !== undefined) {
      if (rules.watchedAt !== true) throw new TraktInputError(`${seasonLabel}.watchedAt is not accepted here.`);
      out.watched_at = watchedAt(season.watchedAt, `${seasonLabel}.watchedAt`);
    }
    if (season.episodes !== undefined) {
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
    }
    return out;
  });
}

function buildItem(item: ItemInput, bucket: Bucket, label: string, rules: ItemRules, counter: Counter): JsonBody {
  counter.add(label);
  const out: JsonBody = { ids: traktIds(item.ids, `${label}.ids`) };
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
  }
  return out;
}

/**
 * Validate the items in each bucket and build the request body. At least one item is required and
 * at most `MAX_BATCH_ITEMS` in total.
 */
export function buildSyncBody(
  input: BucketInput,
  buckets: readonly Bucket[],
  rules: ItemRules,
  options: { readonly historyIds?: readonly number[] | undefined } = {},
): JsonBody {
  const counter = new Counter();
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
