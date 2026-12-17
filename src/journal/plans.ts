/**
 * How to reverse each kind of Trakt write, worked out from exactly what was sent and what Trakt
 * answered. A plan is only offered when it touches exactly the items that call changed:
 *
 * - Sync-style writes (watchlist, ratings, list items, hidden recommendations) answer with per-type
 *   counts (`added` / `deleted` / `existing`) and a `not_found` list, but never say which items
 *   the counts refer to. Items Trakt did not find are dropped; then a type whose count equals the
 *   remaining items is exact, a count of 0 means nothing of that type changed, and any other count
 *   is ambiguous (some items were already there or already gone), so the entry is irreversible
 *   rather than risk touching items the call did not change.
 * - Values Trakt does not return and this app did not read first (removed rating values, removed
 *   plays, deleted comments, deleted playback progress) cannot be restored: irreversible.
 *
 * Reversing the right items does not always restore every prior value. Those caveats are part of
 * the plan (`note`), shown in the write's receipt (`historyLog.undoNote`), in `historyLog.list` /
 * `get`, and in the `allowRemoval` refusal, before anything is removed:
 *
 * - `ratings.add`: Trakt counts a re-rating as `added` without saying an old rating existed, and
 *   this app deliberately does not read ratings before every write (each read spends GET quota
 *   against Trakt's 429 limits). So undoing a re-rating removes the rating; it does not put the
 *   earlier value back.
 * - `watchlist.remove` / `lists.removeItems`: items come back without their original added date,
 *   rank or notes. `recommendations.hide`: undo unhides even if the item was hidden before.
 */
import type { TraktIds } from "../validation.js";
import { isRecord } from "../tools/common.js";
import type { UndoPlan } from "./store.js";

export type PlanResult = { readonly undo: UndoPlan; readonly reason?: undefined } | { readonly undo: null; readonly reason: string };

const irreversible = (reason: string): PlanResult => ({ undo: null, reason });
const reversible = (undo: UndoPlan): PlanResult => ({ undo });

type SyncBucket = "movies" | "shows" | "seasons" | "episodes";
type IdsItem = { readonly ids: TraktIds };
type IdsBody = Partial<Record<SyncBucket, IdsItem[]>>;

const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b))) : inner,
  );

/** Same `ids` object, whatever the key order. */
export const sameIds = (a: unknown, b: unknown): boolean => sortedJson(a) === sortedJson(b);

const count = (response: unknown, key: string, bucket: string): number => {
  const group = isRecord(response) ? response[key] : undefined;
  const value = isRecord(group) ? group[bucket] : undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
};

const notFound = (response: unknown, bucket: string): unknown[] => {
  const group = isRecord(response) ? response.not_found : undefined;
  const list = isRecord(group) ? group[bucket] : undefined;
  return Array.isArray(list) ? list : [];
};

/** The `ids` of each item in a request bucket. */
const sentItems = (body: unknown, bucket: string): IdsItem[] => {
  const list = isRecord(body) ? body[bucket] : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is IdsItem => isRecord(item) && isRecord(item.ids)).map((item) => ({ ids: item.ids }));
};

/**
 * The items a sync-style call certainly changed, by bucket, or why that cannot be known.
 * `countKey` is `added` or `deleted`.
 */
export function exactItems(
  body: unknown,
  response: unknown,
  countKey: "added" | "deleted",
  buckets: readonly SyncBucket[],
): { readonly items: IdsBody; readonly total: number } | { readonly ambiguous: string } {
  const items: IdsBody = {};
  let total = 0;
  for (const bucket of buckets) {
    const sent = sentItems(body, bucket);
    if (sent.length === 0) continue;
    const missing = notFound(response, bucket).map((item) => (isRecord(item) ? item.ids : undefined));
    const found = sent.filter((item) => !missing.some((ids) => ids !== undefined && sameIds(ids, item.ids)));
    const changed = count(response, countKey, bucket);
    if (changed === 0) continue;
    const distinct = new Set(found.map((item) => sortedJson(item.ids))).size;
    if (changed !== found.length || distinct !== found.length) {
      return {
        ambiguous: `Trakt reported ${changed} of ${found.length} ${bucket} ${countKey === "added" ? "added" : "removed"} without saying which, so an undo could touch items this call did not change.`,
      };
    }
    items[bucket] = found;
    total += found.length;
  }
  return { items, total };
}

const SYNC_BUCKETS: readonly SyncBucket[] = ["movies", "shows", "seasons", "episodes"];
const REC_BUCKETS: readonly SyncBucket[] = ["movies", "shows"];

/** Shared logic for "reverse a sync-style call by sending the same items to the opposite endpoint". */
function syncPlan(
  body: unknown,
  response: unknown,
  countKey: "added" | "deleted",
  buckets: readonly SyncBucket[],
  nothingChanged: string,
  make: (items: IdsBody) => UndoPlan,
): PlanResult {
  const exact = exactItems(body, response, countKey, buckets);
  if ("ambiguous" in exact) return irreversible(exact.ambiguous);
  if (exact.total === 0) return irreversible(nothingChanged);
  return reversible(make(exact.items));
}

export const planWatchlistAdd = (body: unknown, response: unknown): PlanResult =>
  syncPlan(body, response, "added", SYNC_BUCKETS, "Nothing was added to the watchlist (already there or not found).", (items) => ({
    action: "watchlist.remove",
    payload: { body: items },
    destructive: true,
  }));

export const planWatchlistRemove = (body: unknown, response: unknown): PlanResult =>
  syncPlan(body, response, "deleted", SYNC_BUCKETS, "Nothing was removed from the watchlist (not on it or not found).", (items) => ({
    action: "watchlist.add",
    payload: { body: items },
    destructive: false,
    note: "Undo adds the items back; their original added date, rank and notes are not restored.",
  }));

export const planRatingsAdd = (body: unknown, response: unknown): PlanResult =>
  syncPlan(body, response, "added", SYNC_BUCKETS, "No rating was set (items not found).", (items) => ({
    action: "ratings.remove",
    payload: { body: items },
    destructive: true,
    note: "Undo removes the ratings this call set. Trakt does not say whether an item already had a rating and this app does not read it first, so if this call changed an existing rating, the earlier rating value is not restored (the item ends up unrated).",
  }));

export const RATINGS_REMOVE_REASON =
  "Trakt's answer to a rating removal holds only counts, and the removed rating values were not read beforehand, so they cannot be restored. If you know them, rate the items again with ratings.add.";

export const HISTORY_REMOVE_REASON =
  "Trakt's answer to a history removal holds only counts: it does not say which plays (or their watch times) were deleted, and removing a movie or episode by its IDs deletes every play of it. The plays cannot be recreated exactly; add them back with history.add if you know the watch times.";

export const PLAYBACK_REMOVE_REASON = "Trakt cannot restore deleted playback progress.";

export const COMMENT_DELETE_REASON = "Trakt cannot restore a deleted comment, and its text was not kept.";

export function planListAddItems(list: string, body: unknown, response: unknown): PlanResult {
  return syncPlan(body, response, "added", SYNC_BUCKETS, "Nothing was added to the list (already on it or not found).", (items) => ({
    action: "lists.removeItems",
    payload: { list, body: items },
    destructive: true,
  }));
}

export function planListRemoveItems(list: string, body: unknown, response: unknown): PlanResult {
  return syncPlan(body, response, "deleted", SYNC_BUCKETS, "Nothing was removed from the list (not on it or not found).", (items) => ({
    action: "lists.addItems",
    payload: { list, body: items },
    destructive: false,
    note: "Undo adds the items back; their original rank, added date and notes are not restored.",
  }));
}

export function planListCreate(response: unknown): PlanResult {
  const ids = isRecord(response) && isRecord(response.ids) ? response.ids : undefined;
  const trakt = ids?.trakt;
  if (typeof trakt !== "number" || !Number.isSafeInteger(trakt) || trakt < 1) {
    return irreversible("Trakt's answer did not include the new list's Trakt ID.");
  }
  return reversible({
    action: "lists.delete",
    payload: { list: String(trakt), name: isRecord(response) && typeof response.name === "string" ? response.name : null },
    destructive: true,
    note: "Undo deletes the list, and is refused if the list has any items by then.",
  });
}

/** The `ids` object for a path ID a recommendation tool took: Trakt ID, IMDb ID or slug. */
export function idsForPathId(id: string): TraktIds {
  if (/^[0-9]+$/.test(id)) return { trakt: Number(id) };
  if (/^tt[0-9]+$/.test(id)) return { imdb: id };
  return { slug: id };
}

export function planRecommendationHide(type: "movie" | "show", id: string): PlanResult {
  return reversible({
    action: "recommendations.unhide",
    payload: { body: { [`${type}s`]: [{ ids: idsForPathId(id) }] } },
    destructive: false,
    note: "Trakt does not say whether the item was already hidden; undo unhides it either way.",
  });
}

export const planRecommendationUnhide = (body: unknown, response: unknown): PlanResult =>
  syncPlan(body, response, "deleted", REC_BUCKETS, "Nothing was unhidden (not hidden or not found).", (items) => ({
    action: "recommendations.hide",
    payload: { body: items },
    destructive: false,
  }));

/** A check-in can be cancelled while it is still the active one. */
export function planCheckin(type: "movie" | "episode", response: unknown): PlanResult {
  const item = isRecord(response) ? response[type] : undefined;
  const trakt = isRecord(item) && isRecord(item.ids) ? item.ids.trakt : undefined;
  if (typeof trakt !== "number" || !Number.isSafeInteger(trakt)) {
    return irreversible("Trakt's answer did not identify the checked-in item, so it cannot be matched to cancel it.");
  }
  const checkinId = isRecord(response) && typeof response.id === "number" ? response.id : null;
  return reversible({
    action: "checkin.cancel",
    payload: { type, trakt, checkinId },
    destructive: true,
    note: "Undo cancels the check-in only while it is still your active check-in. After it finishes it is a play in your history: find it with history.get and remove it with history.remove.",
  });
}

// ── History plays ──────────────────────────────────────────────────────────

/** One play `history.add` recorded, and the window its `watched_at` must fall in. */
export type PlaySpec =
  | { readonly type: "movie" | "episode"; readonly ids: TraktIds; readonly from: string; readonly to: string }
  | { readonly type: "episode"; readonly show: TraktIds; readonly season: number; readonly number: number; readonly from: string; readonly to: string };

/** Margin around the request time for plays Trakt timestamped "now". Covers clock differences. */
export const NOW_WINDOW_MS = 60_000;
/** Margin around an explicit `watched_at` (Trakt keeps whole seconds). */
export const EXACT_WINDOW_MS = 1_000;

const windowAround = (at: string | undefined, sentAt: { start: number; end: number }): { from: string; to: string } | "inexact" => {
  if (at === undefined) {
    return { from: new Date(sentAt.start - NOW_WINDOW_MS).toISOString(), to: new Date(sentAt.end + NOW_WINDOW_MS).toISOString() };
  }
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "inexact";
  return { from: new Date(time - EXACT_WINDOW_MS).toISOString(), to: new Date(time + EXACT_WINDOW_MS).toISOString() };
};

const watchedAtOf = (value: unknown): string | undefined => (isRecord(value) && typeof value.watched_at === "string" ? value.watched_at : undefined);

/**
 * Reverse `history.add` by finding each new play (item + watched_at window) at undo time and
 * removing just those play IDs. Trakt does not return the new play IDs, so plays recorded with
 * `released` or `unknown` (no exact time to find them by) make the entry irreversible.
 */
export function planHistoryAdd(body: unknown, response: unknown, sentAt: { start: number; end: number }): PlanResult {
  const specs: PlaySpec[] = [];
  let inexact = false;
  const push = (at: string | undefined, make: (window: { from: string; to: string }) => PlaySpec) => {
    const window = windowAround(at, sentAt);
    if (window === "inexact") inexact = true;
    else specs.push(make(window));
  };
  const record = isRecord(body) ? body : {};
  const missing = (bucket: string, ids: unknown) =>
    notFound(response, bucket).some((item) => isRecord(item) && sameIds(item.ids, ids));

  let movies = 0;
  let episodes = 0;
  for (const movie of Array.isArray(record.movies) ? record.movies : []) {
    if (!isRecord(movie) || missing("movies", movie.ids)) continue;
    movies += 1;
    push(watchedAtOf(movie), (w) => ({ type: "movie", ids: movie.ids as TraktIds, ...w }));
  }
  for (const episode of Array.isArray(record.episodes) ? record.episodes : []) {
    if (!isRecord(episode) || missing("episodes", episode.ids)) continue;
    episodes += 1;
    push(watchedAtOf(episode), (w) => ({ type: "episode", ids: episode.ids as TraktIds, ...w }));
  }
  for (const show of Array.isArray(record.shows) ? record.shows : []) {
    if (!isRecord(show) || missing("shows", show.ids)) continue;
    for (const season of Array.isArray(show.seasons) ? show.seasons : []) {
      if (!isRecord(season) || typeof season.number !== "number") continue;
      for (const episode of Array.isArray(season.episodes) ? season.episodes : []) {
        if (!isRecord(episode) || typeof episode.number !== "number") continue;
        episodes += 1;
        const at = watchedAtOf(episode) ?? watchedAtOf(season) ?? watchedAtOf(show);
        const seasonNumber = season.number;
        const episodeNumber = episode.number;
        push(at, (w) => ({ type: "episode", show: show.ids as TraktIds, season: seasonNumber, number: episodeNumber, ...w }));
      }
    }
  }
  const addedMovies = count(response, "added", "movies");
  const addedEpisodes = count(response, "added", "episodes");
  if (addedMovies + addedEpisodes === 0) return irreversible("No play was added (items not found).");
  if (addedMovies !== movies || addedEpisodes !== episodes) {
    return irreversible(
      `Trakt reported ${addedMovies} movie and ${addedEpisodes} episode play(s) added, but ${movies} and ${episodes} were sent and found, so the new plays cannot be told apart from others.`,
    );
  }
  if (inexact) {
    return irreversible(
      'Some plays were recorded with watchedAt "released" or "unknown"; Trakt does not return new play IDs, so there is no exact time to find them by. Remove them with history.get and history.remove (historyIds).',
    );
  }
  return reversible({
    action: "history.removePlays",
    payload: { plays: specs },
    destructive: true,
    note: "Undo finds each play this call added by item and watch time, then removes only those plays by history ID. It is refused if any play cannot be matched exactly.",
  });
}
