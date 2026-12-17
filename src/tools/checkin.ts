/**
 * Check-ins. Social sharing is never exposed: the request body carries only the item, with no
 * `sharing` object and no `message`, so the model cannot post to Twitter, Mastodon or Tumblr.
 * Trakt then applies the account's own sharing settings, which only the user controls.
 */
import { object } from "apps";
import { writeTool } from "../define.js";
import { TraktInputError } from "../errors.js";
import { traktRequest } from "../http.js";
import { finish } from "../sanitize.js";
import { idsSchema, integer } from "../schemas.js";
import { integerInRange, traktIds } from "../validation.js";
import { fixedPath, isRecord } from "./common.js";

const NOTE =
  "Social sharing is never sent from here; your Trakt account's own sharing settings apply. Fails with HTTP 409 while another check-in is active.";

/** Keep only what identifies the check-in; drop the echoed sharing settings. */
function checkinSummary(data: unknown): unknown {
  if (!isRecord(data)) return data;
  const { id, watched_at, movie, show, episode } = data;
  return { id, watched_at, movie, show, episode };
}

export const checkinMovie = writeTool(
  {
    title: "Check in to a movie",
    description: `Mark a movie as watching now; Trakt records it as watched when its runtime elapses. Use explicit IDs from search. ${NOTE}`,
    input: object({ ids: idsSchema }),
  },
  async (context, input) => {
    const body = { movie: { ids: traktIds(input.ids, "ids") } };
    const response = await traktRequest(context, { method: "POST", target: fixedPath("/checkin"), body });
    return finish(checkinSummary(response.data));
  },
);

export const checkinEpisode = writeTool(
  {
    title: "Check in to an episode",
    description: `Mark an episode as watching now. Identify it by the episode's own IDs, or by the show's IDs plus season and episode numbers. ${NOTE}`,
    input: object({
      ids: idsSchema.optional(),
      show: idsSchema.optional(),
      season: integer(0, 1_000, "Season number (with `show`).").optional(),
      episode: integer(0, 10_000, "Episode number (with `show`).").optional(),
    }),
  },
  async (context, input) => {
    let body: Record<string, unknown>;
    if (input.ids !== undefined) {
      if (input.show !== undefined || input.season !== undefined || input.episode !== undefined) {
        throw new TraktInputError("Pass either the episode's ids, or show + season + episode, not both.");
      }
      body = { episode: { ids: traktIds(input.ids, "ids") } };
    } else {
      if (input.show === undefined || input.season === undefined || input.episode === undefined) {
        throw new TraktInputError("Pass the episode's ids, or show + season + episode.");
      }
      body = {
        show: { ids: traktIds(input.show, "show") },
        episode: {
          season: integerInRange(input.season, "season", 0, 1_000),
          number: integerInRange(input.episode, "episode", 0, 10_000),
        },
      };
    }
    const response = await traktRequest(context, { method: "POST", target: fixedPath("/checkin"), body });
    return finish(checkinSummary(response.data));
  },
);

export const checkinTools = { movie: checkinMovie, episode: checkinEpisode };
