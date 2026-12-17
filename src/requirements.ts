/**
 * The app's account requirements. Both are `user` requirements so the OAuth client a caller signs
 * in with and the client ID sent as `trakt-api-key` always belong to the same person.
 */
import type { MutationContext, QueryContext } from "apps";
import { trakt, traktApiKey } from "./providers.js";

export const requirements = {
  user: {
    accounts: {
      /** Trakt OAuth sign-in (access token, renewed by Executor). */
      trakt,
      /** Client ID of the same Trakt app, sent as `trakt-api-key`. */
      traktApiKey,
    },
  },
};

export type TraktQueryContext = QueryContext<typeof requirements>;
export type TraktMutationContext = MutationContext<typeof requirements>;
