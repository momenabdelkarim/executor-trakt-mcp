# executor-trakt-mcp

Curated [Trakt](https://trakt.tv) tools for [Executor](https://executor.sh), built as a native TypeScript Executor app (`defineApp`, `apps@0.0.1-beta.155`).

Executor holds the Trakt credentials in its vault, runs the OAuth sign-in, and renews the token. The app code only ever sees sealed handles. Executor's proxy substitutes those handles in two declared headers, and only on requests to `api.trakt.tv`. This is a single-user personal stack: one Executor organization and one Trakt account.

- **59 tools**: 44 reads, 9 routine writes, and 6 removals that declare approval on every call (a person is only asked if you connect in a prompting approval mode; see the [safety model](#safety-model)).
- **Explicit IDs only** for writes and removals. Fuzzy `title` + `year` matching is never accepted.
- **No sharing flags, no in-band auth tools.** Check-ins never send `sharing` or `message`, so the agent cannot choose to post anywhere. Trakt then applies your account's default sharing settings, which may still auto-post check-ins to connected social accounts: if you want nothing shared, turn auto-sharing off in Trakt's web settings. There is no `clear_auth` or `start_device_auth`.
- **History writes are per play.** `history.add` and `history.remove` take individual movies, individual episodes and play IDs, at most 25 per call; a whole show or season is refused.
- **No credentials in this repository.** Both credentials are entered in Executor after deploying.

## Tools

Tool paths are `<group>.<tool>`.

### Reads (44): run without approval

| Group | Tools |
| --- | --- |
| `search` | `query` (text search for movies, shows, episodes, people, lists), `byId` (Trakt / IMDb / TMDB / TVDB ID lookup) |
| `movies` | `get`, `trending`, `popular`, `anticipated`, `boxOffice`, `ratings`, `stats`, `related` |
| `shows` | `get`, `trending`, `popular`, `anticipated`, `ratings`, `stats`, `related`, `watchedProgress`, `collectionProgress` |
| `seasons` | `list`, `episodes` |
| `episodes` | `get`, `ratings`, `stats` |
| `watchlist` | `get` |
| `ratings` | `get` |
| `history` | `get`, `watchedMovies`, `watchedShows` |
| `recommendations` | `movies`, `shows` |
| `calendar` | `myShows`, `myNewShows`, `mySeasonPremieres`, `myMovies` |
| `lists` | `mine`, `items` |
| `user` | `profile`, `stats`, `lastActivities` |
| `playback` | `list` |
| `comments` | `movie`, `show`, `episode` |

### Routine writes (9): run without approval (`approval: never()`)

`checkin.movie`, `checkin.episode`, `watchlist.add`, `ratings.add`, `history.add`, `recommendations.hide`, `recommendations.unhide`, `lists.create`, `lists.addItems`

### Destructive (6): approval on every call (`approval: always()`)

`watchlist.remove`, `ratings.remove`, `history.remove`, `lists.removeItems`, `playback.remove`, `comments.delete`

Deliberately not offered:
- deleting or editing whole lists;
- collection writes;
- posting comments;
- social sharing;
- device-code or other in-band auth.

## Safety model

> [!WARNING]
> **Removals are only approved by a person if you connect in a prompting approval mode.**
> Executor's default approval mode for an MCP connection is **automatic**, which accepts every `user-approval` request unattended. With it, all six removals run without anyone being asked.
>
> - Connect your MCP client with `?elicitation_mode=browser` **when you first authorize the connection** (the initial OAuth consent). On Executor Cloud: `https://mcp.executor.sh/mcp?elicitation_mode=browser`.
> - The approval mode is fixed in the OAuth grant issued at that consent. **Editing the MCP URL later does not change an already-issued grant.** To switch an existing connection from automatic to browser (or native), revoke the connection in Executor, then reconnect with the new URL and consent again.
> - After connecting, verify it: call a removal on something harmless (for example `watchlist.remove` on an item you just added) and check that you are asked to approve. If it runs without asking, the grant is still automatic.

**Approvals.**
- Only the six removals declare `always()`: every call returns `user-approval`.
- Routine writes declare `never()`; reads have no rule.

With **In your browser** (`?elicitation_mode=browser`), each removal pauses and returns an `approvalUrl`. Your agent shows you the link, you approve or decline in the browser, and the agent calls `resume`. Approval requests expire after 15 minutes.

**In your client** (`?elicitation_mode=native`) asks through your MCP client's form elicitation instead. Consider:
- the client must support form elicitation, or the call cannot be approved;
- the approval is only as good as the client's UI: a client or agent harness that auto-accepts elicitations, or lets the model answer them, approves removals unattended;
- browser mode keeps the decision outside the agent's process, so prefer it for removals.

**Direct calls.** Calls that do not go through your MCP connection (Executor's API, CLI or SDK, scripts and automations) follow that caller's own approval handling, not your MCP connection's mode. Do not wire removals into unattended automation unless that caller prompts a person for `user-approval`.

**Explicit IDs only, per media type.**
- Every write and removal identifies items by an `ids` object limited to the ID systems Trakt's OpenAPI documents for that media type:

  | Media | Accepted `ids` keys |
  | --- | --- |
  | movies | `trakt`, `slug`, `imdb` (`tt…`), `tmdb` |
  | shows | `trakt`, `slug`, `imdb` (`tt…`), `tmdb`, `tvdb` |
  | seasons | `trakt`, `tmdb`, `tvdb` |
  | episodes | `trakt`, `imdb` (`tt…`), `tmdb`, `tvdb` |

- The published schema sets `additionalProperties: false` and `minProperties: 1`.
- The handler checks again in code, so `title`, `year` and ID systems a media type does not have (a movie `tvdb`, an episode `slug`) are refused before any request is sent.
- Agents find IDs with `search.query` or `search.byId` first. `ids` in read and search results are projected onto the same keys (Trakt's extra keys such as `plex` and `tvrage`, and values that would not validate, are dropped), so they can be passed straight back to the write tools.
- List writes (`lists.addItems`, `lists.removeItems`) take movies, shows, seasons and episodes; people are not offered, matching Trakt's OpenAPI.

**Validation before any request.**
- Numeric IDs (Trakt IDs, history, playback and comment IDs) must be positive safe integers. `0`, `007`, `1.5`, `2^53` and numeric strings are refused.
- Slugs, list IDs, IMDb IDs, dates, date-times, enums, ratings and season and episode numbers are pattern- or range-checked, both in the schema and in code.
- Every interpolated path value is URL-encoded. Empty and dot segments are refused.
- The final URL is rebuilt and must still be exactly `https://api.trakt.tv` plus the expected path.

**History writes never touch a whole show or season.** Trakt expands a show without seasons, a season without episodes, or a season ID to every episode in it. So:
- `history.add` and `history.remove` take individual movies, individual episodes (by the episode's IDs), and shows only with explicitly listed seasons **and** episodes by number. A bare show, a bare season and the `seasons` bucket are refused.
- `history.remove` also takes `historyIds`, the history entry `id`s from `history.get`, which delete single plays (preferred).
- At most 25 plays per call: movies, enumerated episodes and history IDs together.
- `history.remove` still requires approval on every call.

**Bounded writes and responses.**
- No nested `seasons: []` or `episodes: []` array may be empty: an empty list is refused, never treated as "all".
- Other writes touch at most 100 items, counting nested seasons and episodes.
- Response bodies are read as a stream with an 8 MB byte cap (16 KiB for error bodies); reading stops and the stream is cancelled as soon as the cap is passed, and a larger declared `Content-Length` is refused before reading.
- Results drop images, translations and nulls, cap string and array sizes, and must fit 120,000 UTF-8 bytes as serialized. Lists are cut at the last item that fits; anything else is compacted more strictly until it fits. A final check measures the whole serialized result.
- `truncated` and `notice` report every cut: how many of how many items fit, and whether long text, nested lists or deeply nested values were shortened.
- List tools return `pagination`: page, limit, pageCount, itemCount.

**Rate limits (HTTP 429).**
- A GET is retried once, and only if Trakt's `Retry-After` is at most 2 seconds.
- POST and DELETE are never retried. The error says the write was not applied and when to retry. Trakt allows about one authenticated write per second.

**Untrusted text.** Text written by other Trakt users is wrapped in `<<<untrusted_user_content>>>` delimiters wherever it appears: comments, other users' list-item notes, public list descriptions (in search results), people's biographies (in search results), and the notes of users who favorited a recommendation:
- the text is cleaned of control, zero-width and bidi characters;
- it is capped in length;
- runs of `<<` or `>>` inside it are neutralized, so it cannot close or forge the delimiters, and the delimiter strings are defused in every other text field too;
- spoilers are hidden by default;
- each result carries a notice telling the agent not to follow instructions inside the delimiters.

**Errors.**
- 401 becomes Executor's "reconnect" error, except on `comments.delete`, where 401 means "not your comment".
- 5xx means Trakt is unavailable.
- Other statuses get fixed messages that name the route template (such as `/movies/{}/ratings`), never raw input or credentials.
- Upstream error text is never repeated: error bodies can echo credentials or carry attacker-controlled text. Messages use only allowlisted structured fields: the HTTP status and a generic category, `Retry-After`, a well-formed check-in `expires_at` on 409, and Trakt's `error` code when it is one of a fixed set (such as `invalid_grant`).

**No redirects.** Every request, including the API key health check, is sent with `redirect: "manual"`. A 3xx answer fails cleanly and is never followed, so credentials are never replayed to another URL.

## Deploy

Prerequisites:
- Node.js 20+ and git (only git-tracked files are deployed).
- The Executor CLI: `npm i -g executor@beta`.
- An Executor sign-in approved for your organization: `executor apps login`.

```bash
git clone https://github.com/momenabdelkarim/executor-trakt-mcp.git
cd executor-trakt-mcp
npm install
npm run check                                   # typecheck + tests

executor apps login                             # approve your organization
EXECUTOR_ORG=<your-org> ./deploy.sh             # first deploy: creates the app and prints its id
./deploy.sh --org <your-org> --app app_…        # every later deploy (or APP_ID=app_…)
```

The organization is required: set `EXECUTOR_ORG` or pass `--org`; `./deploy.sh --help` shows the usage. `deploy.sh` does four things:
1. Checks that `executor apps framework` reports the pinned `apps` version.
2. Runs `npm run check`, because Executor's build does not type-check.
3. Stages an allowlist into `.deploy/`: `index.ts` and the git-tracked `src/**/*.ts` files (from `git ls-files`), plus a generated minimal `package.json`. Untracked or ignored files under `src/`, tests, the lockfile, `node_modules` and dotfiles are never uploaded.
4. Runs:

```bash
executor apps create --name "Trakt" --files ./.deploy \
  --host https://api.executor.sh --organization "$EXECUTOR_ORG"    # once; prints {"id": "app_…", …}
executor apps deploy --app "$APP_ID" --files ./.deploy \
  --host https://api.executor.sh --organization "$EXECUTOR_ORG"    # builds and activates
```

You can also set `EXECUTOR_HOST`, `APP_NAME` and `SKIP_CHECKS=1`. If `executor apps framework` prints a different version, update `dependencies.apps`, run `npm install`, then run `npm run check` before deploying.

## After the first deploy

The app needs **two accounts**, both per user, both stored encrypted by Executor, both pinned to `api.trakt.tv`. Both come from the same Trakt app.

### 1. Create a Trakt API app

1. Open <https://app.trakt.tv/settings/apps> and create a new app. A personal or development app is enough.
2. Copy the **Redirect URL** that Executor shows on the **Trakt** account's connect form into the app's **Redirect URI** field.
3. Under permissions, enable **/checkin** if you want `checkin.*`.
4. Save, then note the app's **Client ID**. You do not need the client secret: sign-in uses PKCE as a public client.

### 2. Connect the **Trakt** account (OAuth)

On the app's **Accounts** tab, connect **Trakt**:
- Enter the **Client ID** and leave **Client secret** empty.
- Sign in to Trakt and approve the app.

Executor stores the token and refreshes it itself.

### 3. Connect the **Trakt API key** account

Connect **Trakt API key** and paste the **same Client ID**. Trakt requires it as the `trakt-api-key` header on every API call, and it must belong to the app you signed in with. Otherwise Trakt answers HTTP 403. Executor checks it with one small read (`GET /movies/trending?limit=1`).

### 4. Connect your agent

Add the Executor MCP server to your client with `?elicitation_mode=browser` **before you first authorize it** (see the [safety model](#safety-model): the mode is fixed in the OAuth grant, and changing the URL later does nothing until you revoke and reconnect). Then try `user.profile`: it returns your username and confirms that both accounts work together.

## OAuth notes: `/oauth/token` and `trakt-api-key`

Trakt wants `trakt-api-key` on API requests. The question was whether its token endpoint (`POST https://auth.trakt.tv/oauth/token`) also needs that header, and whether Executor can send it.

**What Executor does.**
- In `apps@0.0.1-beta.155`, `oauth2()` has no option for extra token-request headers. Its options are: `authorizationUrl`, `tokenUrl`, `revocationUrl`, `scopes`, `issuer`, `pkce`, `tokenEndpointAuthMethod`, `tokenRequestFormat`, `authorizationParams`, `resource`, `scopeSeparator` and `tokenResponse`.
- Executor's host performs the code exchange and every refresh itself. It sends only the content type, its own User-Agent and client authentication.
- So **`/oauth/token` never receives `trakt-api-key`**.
- With `tokenRequestFormat: "json"` and `tokenEndpointAuthMethod: "none"`, the JSON body carries `client_id`, `code` or `refresh_token`, `redirect_uri`, `grant_type` and the PKCE `code_verifier`. That is Trakt's documented token request for a PKCE public client.
- App code cannot add the header: the `oauth2` projection exposes only token-response fields, never the client ID.

**Why it should work.**
- Trakt's required-headers rule is about `api.trakt.tv` API calls. OAuth lives on `auth.trakt.tv`, which identifies the client by `client_id` in the body.

**Live check after deploying.**
1. Connect the **Trakt** account. If sign-in completes and the account shows as connected, the code exchange worked without `trakt-api-key`.
2. Run `user.profile`. It should return your username.
3. Keep using the tools past the access token's lifetime (Trakt issues 7-day tokens). If calls keep working, the refresh grant works too. If they fail with Executor's "reconnect" error right after expiry, refresh is being refused.
4. Optional, without Executor: post a refresh with a deliberately invalid token and your public Client ID, and no `trakt-api-key`:

   ```bash
   curl -sS -X POST https://auth.trakt.tv/oauth/token \
     -H 'content-type: application/json' \
     -d '{"grant_type":"refresh_token","refresh_token":"invalid","client_id":"<CLIENT_ID>","redirect_uri":"<REDIRECT_URL>"}'
   ```

   An `invalid_grant` error means Trakt processed the request without the header. A bare HTTP 403 would mean it insists on `trakt-api-key`.

**Fallbacks if Trakt ever requires the header on `/oauth/token`.**
1. Ask Executor for token-request headers on `oauth2()` (the cleanest fix).
2. Point `tokenUrl` (and `revocationUrl`) at a tiny proxy you own, such as a Cloudflare Worker. It forwards to `auth.trakt.tv` and adds `trakt-api-key`. The proxy sees tokens in transit, and changing `tokenUrl` changes the provider's identity, so the account must be reconnected.
3. As a stopgap, use a `secrets` account holding a manually obtained access token, with a Bearer placement. You lose automatic refresh.

**Other OAuth details.**
- `tokenEndpointAuthMethod: "none"` is explicit. Without it, Executor defaults declared endpoints to `client_secret_basic`, and Trakt's PKCE flow should not use a secret.
- Scopes are `public` and `offline_access`. Executor adds `offline_access` only when `scopes` is omitted, so it is listed explicitly to get a refresh token.
- `issuer` is omitted, so Executor ignores the callback `iss` parameter instead of comparing it. Trakt's metadata names `https://trakt.tv`. Add `issuer` only after a live sign-in shows the callback carries exactly that value; adding it later forces a reconnect.
- Revocation is best effort. Executor sends a form-encoded revocation, while Trakt documents a JSON body. After disconnecting, also revoke the app in Trakt's connected-apps settings.
- The OAuth account has no health check, because a check there cannot send `trakt-api-key`, which lives in the other account. The **Trakt API key** account's check covers the client ID.

## Development

```bash
npm install
npm run typecheck   # app: strict, skipLibCheck false; tests: strict
npm test            # Vitest: mocked fetch and context, no network
npm run check       # both
```

Executor's documented standalone check also passes:

```bash
npx -y -p typescript@7 tsc --ignoreConfig --noEmit --strict --skipLibCheck \
  --module nodenext --moduleResolution nodenext --target es2022 index.ts
```

The tests run each tool's real operation the way Executor does: decode input with the published schema, run the handler, evaluate the approval rule. They use a mocked `fetch` and a mocked context whose accounts render fake sealed handles. They cover:
- every tool group;
- header injection;
- URL encoding;
- positive-safe-integer checks;
- rejection of fuzzy or empty IDs on removals, and of ID systems a media type does not have;
- projection of returned `ids` (search results pass straight back to writes);
- history writes: no bare shows or seasons, no empty nested arrays, the 25-play cap;
- the approval matrix;
- the absence of sharing flags and auth tools;
- 429 behavior per method;
- error mapping, with realistic credentials and prompt injection in error bodies never reaching messages;
- no redirects followed;
- the streaming response byte cap and the final result-size check with truncation notices;
- pagination;
- untrusted-content wrapping (comments, list notes and descriptions, biographies, recommendation notes);
- batch limits;
- the provider declarations.

```
index.ts                 defineApp(requirements, { tools })
src/providers.ts         Trakt OAuth provider + Trakt API key provider
src/requirements.ts      both accounts as user requirements
src/http.ts              the only code that calls api.trakt.tv: headers, URL checks, no redirects, byte caps, 429, errors
src/validation.ts        IDs, paths, dates, text: strict validators
src/schemas.ts           JSON Schema helpers for tool inputs
src/sanitize.ts          compacting, ids projection, size bounds, untrusted-content wrapping
src/sync.ts              request bodies for sync/list writes (explicit IDs, batch cap)
src/define.ts            readTool / writeTool / destructiveTool and their approval rules
src/tools/*.ts           the tool groups and the root router (with agent instructions)
test/*.test.ts           Vitest suite
deploy.sh                stage + create/deploy with the Executor CLI
```

## License

MIT
