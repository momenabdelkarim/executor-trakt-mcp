/**
 * Check-ins. Social sharing flags are never exposed: the request body carries only the item, with
 * no `sharing` object and no `message`, so the model cannot choose to post anywhere. That does not
 * mean nothing is shared: when `sharing` is omitted, Trakt applies the account's own default
 * sharing settings, which may auto-post check-ins to connected social accounts. Only the user can
 * turn that off, in Trakt's web settings.
 */
import { object } from "apps";
import { writeTool } from "../define.js";
import { TraktInputError } from "../errors.js";
import { finish } from "../sanitize.js";
import { idsSchemaFor, integer } from "../schemas.js";
import { integerInRange, traktIds } from "../validation.js";
import { fixedPath, isRecord } from "./common.js";
import { planCheckin } from "../journal/plans.js";
import { journaledRequest, withLog, type JournalContext } from "../journal/record.js";

const NOTE =
  "This tool never sends sharing flags or a message, but Trakt then applies your account's default sharing settings, which may auto-post the check-in to connected social accounts (turn auto-sharing off in Trakt's web settings to prevent that). Fails with HTTP 409 while another check-in is active.";

/** Keep only what identifies the check-in; drop the echoed sharing settings. */
function checkinSummary(data: unknown): unknown {
  if (!isRecord(data)) return data;
  const { id, watched_at, movie, show, episode } = data;
  return { id, watched_at, movie, show, episode };
}

async function checkIn(context: JournalContext, tool: string, type: "movie" | "episode", body: unknown) {
  const { response, log } = await journaledRequest(context, {
    tool,
    request: { method: "POST", target: fixedPath("/checkin"), body },
    plan: (answer) => planCheckin(type, answer.data),
    summarize: (answer) => checkinSummary(answer.data),
  });
  return withLog(finish(checkinSummary(response.data)), log);
}

export const checkinMovie = writeTool(
  {
    title: "Check in to a movie",
    description: `Mark a movie as watching now; Trakt records it as watched when its runtime elapses. Use explicit IDs from search. ${NOTE}`,
    input: object({ ids: idsSchemaFor("movie") }),
  },
  async (context, input) => {
    const body = { movie: { ids: traktIds(input.ids, "ids", "movie") } };
    return checkIn(context, "checkin.movie", "movie", body);
  },
);

export const checkinEpisode = writeTool(
  {
    title: "Check in to an episode",
    description: `Mark an episode as watching now. Identify it by the episode's own IDs, or by the show's IDs plus season and episode numbers. ${NOTE}`,
    input: object({
      ids: idsSchemaFor("episode").optional(),
      show: idsSchemaFor("show").optional(),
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
      body = { episode: { ids: traktIds(input.ids, "ids", "episode") } };
    } else {
      if (input.show === undefined || input.season === undefined || input.episode === undefined) {
        throw new TraktInputError("Pass the episode's ids, or show + season + episode.");
      }
      body = {
        show: { ids: traktIds(input.show, "show", "show") },
        episode: {
          season: integerInRange(input.season, "season", 0, 1_000),
          number: integerInRange(input.episode, "episode", 0, 10_000),
        },
      };
    }
    return checkIn(context, "checkin.episode", "episode", body);
  },
);

export const checkinTools = { movie: checkinMovie, episode: checkinEpisode };
