/** The connected user: profile, stats, sync activity and playback progress. */
import { object } from "apps";
import { destructiveTool, readTool } from "../define.js";
import { traktRequest } from "../http.js";
import { finish } from "../sanitize.js";
import { dateTimeSchema, enumOf, limitSchema, pageSchema, positiveId } from "../schemas.js";
import { isoDateTime, joinPath, oneOf, positiveSafeInteger, traktPath } from "../validation.js";
import { fixedPath, getResult, isRecord, paging } from "./common.js";
import { PLAYBACK_REMOVE_REASON } from "../journal/plans.js";
import { journaledRequest, withLog } from "../journal/record.js";

/**
 * Only the parts of `/users/settings` an agent needs. Connections, sharing text, UUIDs and any
 * contact details are left out.
 */
function profileSummary(data: unknown): unknown {
  if (!isRecord(data)) return null;
  const user = isRecord(data.user) ? data.user : {};
  const account = isRecord(data.account) ? data.account : {};
  const ids = isRecord(user.ids) ? user.ids : {};
  return {
    username: user.username,
    slug: ids.slug,
    name: user.name,
    private: user.private,
    vip: user.vip,
    vip_ep: user.vip_ep,
    joined_at: user.joined_at,
    location: user.location,
    timezone: account.timezone,
    date_format: account.date_format,
    time_24hr: account.time_24hr,
    limits: data.limits,
  };
}

export const userProfile = readTool(
  {
    title: "My profile",
    description:
      "Your Trakt username, VIP status, timezone and account limits (list and watchlist sizes). Also confirms both Trakt accounts are connected.",
    input: object({}),
  },
  async (context) => {
    const response = await traktRequest(context, { method: "GET", target: fixedPath("/users/settings") });
    return finish(profileSummary(response.data));
  },
);

export const userStats = readTool(
  {
    title: "My stats",
    description: "Your totals: movies and episodes watched, minutes, collected, rated, comments and more.",
    input: object({}),
  },
  async (context) => getResult(context, fixedPath("/users/me/stats")),
);

export const userLastActivities = readTool(
  {
    title: "Last activities",
    description:
      "When each part of your library last changed (watched, rated, watchlisted, lists, comments). Compare with earlier values to see whether anything changed.",
    input: object({}),
  },
  async (context) => getResult(context, fixedPath("/sync/last_activities")),
);

const PLAYBACK_TYPES = ["movies", "episodes"] as const;

export const playbackList = readTool(
  {
    title: "Playback progress",
    description:
      "Movies and episodes you paused partway through, most recent first, with progress percent. Each has an `id` that playback.remove accepts.",
    input: object({
      type: enumOf(PLAYBACK_TYPES, "Only movies or episodes.").optional(),
      startAt: dateTimeSchema("Only items paused at or after this ISO 8601 UTC time.").optional(),
      endAt: dateTimeSchema("Only items paused at or before this ISO 8601 UTC time.").optional(),
      page: pageSchema,
      limit: limitSchema(),
    }),
  },
  async (context, input) => {
    const { page, limit } = paging(input);
    let target = fixedPath("/sync/playback");
    if (input.type !== undefined) target = joinPath(target, fixedPath(`/${oneOf(input.type, PLAYBACK_TYPES, "type")}`));
    return getResult(context, target, {
      start_at: input.startAt === undefined ? undefined : isoDateTime(input.startAt, "startAt"),
      end_at: input.endAt === undefined ? undefined : isoDateTime(input.endAt, "endAt"),
      page,
      limit,
    });
  },
);

export const playbackRemove = destructiveTool(
  {
    title: "Remove playback progress",
    description: "Delete one paused playback item, so it no longer resumes. Takes the item's `id` from playback.list.",
    input: object({ id: positiveId("Playback item `id` from playback.list.") }),
  },
  async (context, input) => {
    const id = positiveSafeInteger(input.id, "id");
    const { response, log } = await journaledRequest(context, {
      tool: "playback.remove",
      request: { method: "DELETE", target: traktPath`/sync/playback/${id}` },
      plan: () => ({ undo: null, reason: PLAYBACK_REMOVE_REASON }),
      summarize: (answer) => ({ status: answer.status }),
    });
    return withLog(finish({ removed: true, id, status: response.status }), log);
  },
);

export const userTools = { profile: userProfile, stats: userStats, lastActivities: userLastActivities };
export const playbackTools = { list: playbackList, remove: playbackRemove };
