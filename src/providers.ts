/**
 * Credential declarations. Executor stores both accounts encrypted in its vault, renews the OAuth
 * token itself, and hands app code only sealed handles that its outbound proxy substitutes on
 * requests to api.trakt.tv, in exactly the declared header.
 *
 * Trakt needs two credentials on every API call: the user's OAuth access token
 * (`Authorization: Bearer …`) and the app's client ID (`trakt-api-key: …`). Executor's `oauth2`
 * method exposes only the token to app code; the OAuth client ID stays host-owned. So the client
 * ID is a second, sealed `secrets` account. That keeps it out of source control and pins it to
 * api.trakt.tv the same way as the token.
 *
 * Changing anything here except `hosts`, `health` and setup help (`clientGuide`, `guide`, field
 * descriptions) changes the provider's identity, and connected accounts must be connected again.
 */
import { bearer, defineProvider, header, oauth2, object, ProviderError, secrets, string } from "apps";
import { TRAKT_API_HOST, TRAKT_API_ORIGIN, TRAKT_API_VERSION, USER_AGENT } from "./constants.js";

const TRAKT_APPS_URL = "https://app.trakt.tv/settings/apps";

/**
 * Trakt OAuth 2.0: authorization code with PKCE (S256) as a public client, as Trakt recommends.
 * All OAuth traffic goes to auth.trakt.tv and is performed by Executor, not by app code.
 *
 * - `tokenEndpointAuthMethod: "none"`: Trakt's PKCE guide says not to send a client secret.
 *   Without it Executor would default declared endpoints to `client_secret_basic`.
 * - `tokenRequestFormat: "json"`: Trakt's token endpoint takes a JSON body (with `client_id`).
 * - `offline_access`: requested explicitly; Executor adds it only when `scopes` is omitted.
 * - No `issuer`: Executor then ignores a callback `iss` parameter instead of comparing it. Trakt's
 *   metadata names `https://trakt.tv`; declare it only after a live sign-in shows the callback
 *   carries that exact value (adding it later changes the provider and forces a reconnect).
 */
export const trakt = defineProvider({
  name: "Trakt",
  hosts: [TRAKT_API_HOST],
  auth: {
    oauth: oauth2({
      authorizationUrl: "https://auth.trakt.tv/oauth/authorize",
      tokenUrl: "https://auth.trakt.tv/oauth/token",
      revocationUrl: "https://auth.trakt.tv/oauth/revoke",
      scopes: ["public", "offline_access"],
      tokenEndpointAuthMethod: "none",
      tokenRequestFormat: "json",
      request: ({ access_token }) => bearer(access_token),
      clientGuide: `
        1. Open [Trakt API apps](${TRAKT_APPS_URL}) and create a new app. A personal app is enough.
        2. Paste the **Redirect URL** shown above into the app's **Redirect URI** field.
        3. Under permissions, enable **/checkin** if you want the check-in tools.
        4. Save, then copy the app's **Client ID** into **Client ID** below. Leave **Client secret** empty: sign-in uses PKCE without a secret.
        5. Use the same Client ID for this app's separate **Trakt API key** account.
      `,
    }),
  },
});

/**
 * The Trakt app's client ID, sent as `trakt-api-key` on every api.trakt.tv request. Trakt calls the
 * client ID public, but it is still kept sealed: app code sees only a handle, and the proxy places
 * it only in the `trakt-api-key` header to api.trakt.tv.
 */
export const traktApiKey = defineProvider({
  name: "Trakt API key",
  hosts: [TRAKT_API_HOST],
  auth: {
    clientId: secrets({
      label: "Trakt client ID",
      guide: `
        Use the **Client ID** of the same Trakt app you sign in with on the **Trakt** account.
        Trakt requires it as the \`trakt-api-key\` header on every API call.
      `,
      fields: object({
        clientId: string({
          title: "Client ID",
          minLength: 1,
          description: `The Client ID shown for your app under [Trakt API apps](${TRAKT_APPS_URL}). Do not paste the client secret.`,
        }),
      }),
      request: ({ clientId }) => header("trakt-api-key", clientId),
    }),
  },
  /** One unauthenticated, read-only call that Trakt answers with 403 for an unknown client ID. */
  health: async ({ account, fetch, signal }) => {
    const response = await fetch(`${TRAKT_API_ORIGIN}/movies/trending?page=1&limit=1`, {
      signal,
      // Never follow a redirect: the client ID must not be replayed to any other URL.
      redirect: "manual",
      headers: {
        ...account.headers(),
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "trakt-api-version": TRAKT_API_VERSION,
      },
    });
    try {
      await response.body?.cancel();
    } catch {
      // Only the status matters.
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new Error(`Trakt answered with an unexpected redirect (HTTP ${response.status}) while checking the client ID; it was not followed.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError({ reason: "unauthorized", status: response.status });
    }
    if (response.status === 429) throw new ProviderError({ reason: "rate_limited", status: 429 });
    if (response.status >= 500) throw new ProviderError({ reason: "unavailable", status: response.status });
    if (!response.ok) throw new Error(`Trakt answered HTTP ${response.status} while checking the client ID.`);
  },
});
