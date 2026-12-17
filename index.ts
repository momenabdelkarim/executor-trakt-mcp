/**
 * Trakt for Executor: a curated set of Trakt.tv tools as a native Executor app.
 *
 * Accounts (both per user, both stored encrypted by Executor, both pinned to api.trakt.tv):
 * - `trakt`: Trakt OAuth (authorization code + PKCE, public client), renewed by Executor.
 * - `traktApiKey`: the same Trakt app's client ID, sent as the `trakt-api-key` header.
 *
 * Reads and routine writes run directly; every removal requires approval (`always()`).
 * See README.md for setup, deployment and the approval-mode requirement.
 */
import { defineApp } from "apps";
import { requirements } from "./src/requirements.js";
import { tools } from "./src/tools/index.js";

export default defineApp(requirements, { tools });
