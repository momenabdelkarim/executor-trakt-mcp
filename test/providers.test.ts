/**
 * Credential declarations: Trakt OAuth (PKCE public client, JSON token requests, offline access)
 * and the client ID sent as `trakt-api-key`, both pinned to api.trakt.tv. No credential values
 * live in the code.
 */
import { ProviderError } from "apps";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import app from "../index.js";
import { trakt, traktApiKey } from "../src/providers.js";
import { FAKE_CLIENT_ID_HANDLE, emptyResponse, jsonResponse } from "./helpers.js";

interface Placement {
  readonly in: string;
  readonly name: string;
  readonly value: ReadonlyArray<string | { field: string }>;
}

const declaredAccounts = () => {
  const symbol = Object.getOwnPropertySymbols(app).find((s) => String(s) === "Symbol(apps.App)")!;
  return (app as unknown as Record<symbol, { accounts: { user: Record<string, { hosts: string[]; auth: Record<string, { config?: Record<string, unknown>; request: Placement[] }> }> } }>)[symbol]!
    .accounts.user;
};

describe("Trakt OAuth account", () => {
  const oauth = declaredAccounts().trakt!.auth.oauth!;

  it("uses Trakt's auth.trakt.tv endpoints", () => {
    expect(oauth.config).toMatchObject({
      authorizationUrl: "https://auth.trakt.tv/oauth/authorize",
      tokenUrl: "https://auth.trakt.tv/oauth/token",
      revocationUrl: "https://auth.trakt.tv/oauth/revoke",
    });
  });

  it("is a PKCE public client with JSON token requests and offline access", () => {
    expect(oauth.config).toMatchObject({
      scopes: ["public", "offline_access"],
      tokenEndpointAuthMethod: "none",
      tokenRequestFormat: "json",
    });
    // PKCE is on unless explicitly disabled with `pkce: false`.
    expect(oauth.config).not.toHaveProperty("pkce");
    // No issuer: Executor ignores the callback `iss` instead of comparing it (see README).
    expect(oauth.config).not.toHaveProperty("issuer");
    expect(oauth.config).not.toHaveProperty("clientId");
    expect(oauth.config).not.toHaveProperty("clientSecret");
  });

  it("places the access token only as a Bearer authorization header on api.trakt.tv", () => {
    expect(declaredAccounts().trakt!.hosts).toEqual(["api.trakt.tv"]);
    expect(oauth.request).toEqual([{ in: "header", name: "authorization", value: ["Bearer ", { field: "access_token" }] }]);
  });

  it("guides the user through creating a Trakt app without a client secret", () => {
    const guide = (trakt.auth.oauth as unknown as { clientGuide: string }).clientGuide;
    expect(guide).toContain("https://app.trakt.tv/settings/apps");
    expect(guide).toContain("/checkin");
    expect(guide).toMatch(/Leave \*\*Client secret\*\* empty/);
  });
});

describe("Trakt API key account", () => {
  const key = declaredAccounts().traktApiKey!;

  it("places the client ID only as trakt-api-key on api.trakt.tv", () => {
    expect(key.hosts).toEqual(["api.trakt.tv"]);
    expect(key.auth.clientId!.request).toEqual([{ in: "header", name: "trakt-api-key", value: [{ field: "clientId" }] }]);
  });

  type HealthInput = { account: { headers(): Record<string, string> }; fetch: typeof fetch; signal: AbortSignal };
  /** The SDK stores the check as `{ run }`, returning an Effect; run it as the host would. */
  const healthRun = (traktApiKey.health as unknown as { run: (input: HealthInput) => Effect.Effect<void, unknown> }).run;
  const health = async (input: HealthInput): Promise<void> => {
    const exit = await Effect.runPromiseExit(healthRun(input));
    if (exit._tag === "Success") return;
    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail" || reason._tag === "Die");
    throw failure === undefined ? new Error("interrupted") : failure._tag === "Fail" ? failure.error : failure.defect;
  };

  const check = async (response: Response) => {
    const seen: Array<{ url: string; headers: Headers; redirect: RequestRedirect | undefined }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect });
      return response;
    }) as typeof fetch;
    const outcome = health({
      account: { headers: () => ({ "trakt-api-key": FAKE_CLIENT_ID_HANDLE }) },
      fetch: fetchMock,
      signal: new AbortController().signal,
    });
    return { outcome, seen };
  };

  it("checks the client ID with one small read-only call", async () => {
    const { outcome, seen } = await check(jsonResponse([]));
    await expect(outcome).resolves.toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.trakt.tv/movies/trending?page=1&limit=1");
    expect(seen[0]!.headers.get("trakt-api-key")).toBe(FAKE_CLIENT_ID_HANDLE);
    expect(seen[0]!.headers.get("trakt-api-version")).toBe("2");
    expect(seen[0]!.headers.get("authorization")).toBeNull();
  });

  it.each([401, 403])("reports HTTP %i as an unauthorized client ID", async (status) => {
    const { outcome } = await check(emptyResponse(status));
    const error = await outcome.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ reason: "unauthorized", status });
  });

  it("never follows a redirect while checking the client ID", async () => {
    const { outcome, seen } = await check(new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
    await expect(outcome).rejects.toThrow(/unexpected redirect \(HTTP 302\)/);
    expect(seen[0]!.redirect).toBe("manual");
  });

  it("reports rate limits and outages distinctly", async () => {
    await expect((await check(emptyResponse(429))).outcome).rejects.toMatchObject({ reason: "rate_limited" });
    await expect((await check(emptyResponse(503))).outcome).rejects.toMatchObject({ reason: "unavailable" });
    await expect((await check(emptyResponse(404))).outcome).rejects.toThrow(/HTTP 404/);
  });
});

describe("no credentials in code", () => {
  it("declares only field references, never literal credential values", () => {
    const accounts = declaredAccounts();
    for (const account of Object.values(accounts)) {
      for (const method of Object.values(account.auth)) {
        for (const placement of method.request) {
          for (const part of placement.value) {
            if (typeof part === "string") expect(part).toBe("Bearer ");
            else expect(part).toHaveProperty("field");
          }
        }
      }
    }
  });
});
