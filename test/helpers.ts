/**
 * Test harness: runs the app's real operations the way Executor does (decode input with the
 * declared schema, then run the handler), against a mocked `fetch` and a mocked tool context.
 * No network access: every request is answered by the queue below, and an unexpected request
 * fails the test.
 */
import { Effect, Schema } from "effect";
import { tools } from "../src/tools/index.js";
import { TestSql } from "./sqlite.js";

/** Sealed-handle stand-ins, shaped like Executor's `exsec_` handles. Not real credentials. */
export const FAKE_TOKEN_HANDLE = "exsec2_test_oauth_handle";
export const FAKE_CLIENT_ID_HANDLE = "exsec2_test_client_id_handle";

/** The native operation shape the apps SDK stores (internal; only used to drive tests). */
export interface NativeOperation {
  readonly kind: "query" | "mutation";
  readonly title?: string;
  readonly description?: string;
  readonly annotations?: Record<string, unknown>;
  readonly input: Schema.Decoder<unknown>;
  readonly output?: Schema.Decoder<unknown>;
  readonly approval?: (context: { toolName: string; toolInput: unknown; signal: AbortSignal }) => Effect.Effect<string, unknown>;
  readonly run: (context: unknown, input: unknown) => Effect.Effect<unknown, unknown>;
}

interface NativeRouter {
  readonly kind: "router";
  readonly meta?: Record<string, unknown>;
  readonly children: Record<string, NativeRouter | NativeOperation>;
}

/** The root router's native node. */
export function rootRouter(): NativeRouter {
  const symbol = Object.getOwnPropertySymbols(tools).find((s) => String(s) === "Symbol(apps.Router)");
  if (symbol === undefined) throw new Error("router symbol not found");
  return (tools as unknown as Record<symbol, NativeRouter>)[symbol]!;
}

/** Every operation, keyed by its tool path such as `movies.trending`. */
export function allTools(): Map<string, NativeOperation> {
  const out = new Map<string, NativeOperation>();
  const walk = (node: NativeRouter, prefix: string) => {
    for (const [key, child] of Object.entries(node.children)) {
      const path = prefix === "" ? key : `${prefix}.${key}`;
      if (child.kind === "router") walk(child, path);
      else out.set(path, child);
    }
  };
  walk(rootRouter(), "");
  return out;
}

export function tool(path: string): NativeOperation {
  const op = allTools().get(path);
  if (op === undefined) throw new Error(`no tool ${path}`);
  return op;
}

/** Decode input with the tool's declared schema, as the host does before calling a handler. */
export function decodeInput(path: string, input: unknown): unknown {
  return Schema.decodeUnknownSync(tool(path).input)(input);
}

/** The approval decision Executor would see for a call. */
export async function approvalOf(path: string, toolInput: unknown = {}): Promise<string> {
  const op = tool(path);
  if (op.approval === undefined) return "approved (no rule)";
  return Effect.runPromise(op.approval({ toolName: path, toolInput, signal: new AbortController().signal }));
}

export interface RecordedRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  /** The fetch redirect mode the client asked for. */
  readonly redirect: RequestRedirect | undefined;
}

export type Responder = Response | ((request: RecordedRequest) => Response | Promise<Response>);

/** A JSON response. */
export function jsonResponse(data: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

export function emptyResponse(status = 204, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

export function paginationHeaders(page: number, limit: number, pageCount: number, itemCount: number): Record<string, string> {
  return {
    "x-pagination-page": String(page),
    "x-pagination-limit": String(limit),
    "x-pagination-page-count": String(pageCount),
    "x-pagination-item-count": String(itemCount),
  };
}

/** The Executor account ID of the mocked Trakt OAuth account (partitions the write log). */
export const FAKE_ACCOUNT_ID = "acc_test_trakt_oauth";

/**
 * A mocked tool context with a queue of canned responses, a record of every request, and an
 * in-memory app SQLite built from `migrations/` (shared across mocks when `db` is passed).
 */
export function mockContext(
  options: { apiKeyHeaders?: Record<string, string>; authHeaders?: Record<string, string>; db?: TestSql; accountId?: string } = {},
) {
  const db = options.db ?? new TestSql();
  const requests: RecordedRequest[] = [];
  const queue: Responder[] = [];
  const controller = new AbortController();
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const request: RecordedRequest = { url, method: init.method ?? "GET", headers, body, redirect: init.redirect };
    requests.push(request);
    const next = queue.shift();
    if (next === undefined) throw new Error(`Unexpected request: ${request.method} ${url.href}`);
    return typeof next === "function" ? next(request) : next;
  };
  const context = {
    fetch,
    signal: controller.signal,
    user: {
      accounts: {
        trakt: {
          id: options.accountId ?? FAKE_ACCOUNT_ID,
          headers: () => options.authHeaders ?? { authorization: `Bearer ${FAKE_TOKEN_HANDLE}` },
        },
        traktApiKey: { headers: () => options.apiKeyHeaders ?? { "trakt-api-key": FAKE_CLIENT_ID_HANDLE } },
      },
    },
  };
  return {
    context,
    controller,
    requests,
    db,
    /** Queue responses for the next requests, in order. */
    respond(...responders: Responder[]) {
      queue.push(...responders);
      return this;
    },
    /** The only request made; fails if there was not exactly one. */
    get only(): RecordedRequest {
      if (requests.length !== 1) throw new Error(`expected 1 request, saw ${requests.length}`);
      return requests[0]!;
    },
    get pending(): number {
      return queue.length;
    },
  };
}

export type MockContext = ReturnType<typeof mockContext>;

export interface ToolOutput {
  readonly data: unknown;
  readonly pagination?: { page: number; limit: number; pageCount?: number; itemCount?: number };
  readonly truncated?: boolean;
  readonly notice?: string;
  readonly historyLog?: {
    readonly entryId?: string;
    readonly reversible?: boolean;
    readonly undoRequiresApproval?: boolean;
    readonly irreversibleReason?: string;
    readonly undoNote?: string;
    readonly error?: string;
  };
}

/**
 * The context a handler gets: queries see read-only SQL, mutations writable SQL, and both refuse
 * statements once the call's signal has aborted, as Executor's `ctx.sql` does.
 */
export function contextFor(op: NativeOperation, mock: MockContext): unknown {
  const signal = mock.controller.signal;
  return { ...mock.context, sql: op.kind === "query" ? mock.db.reader(signal) : mock.db.bind(signal) };
}

/** Drop `undefined` object entries (and turn array holes into `null`), as Executor does first. */
function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value, (item) => (item === undefined ? null : withoutUndefined(item)));
  if (typeof value !== "object" || value === null) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, withoutUndefined(item)]),
  );
}

/**
 * Decode a handler's result with the tool's declared `output` schema, as Executor's
 * `decodeToolOutput` does before the caller sees it: fields the schema does not declare are dropped.
 */
export function decodeOutput(path: string, output: unknown): unknown {
  const schema = tool(path).output;
  const cleaned = withoutUndefined(output);
  return schema === undefined ? cleaned : Schema.decodeUnknownSync(schema)(cleaned);
}

/**
 * Decode input, run a tool against a mock context, and decode its result with the declared output
 * schema, as Executor does. Rejects with the handler's own error.
 */
export async function run(path: string, input: unknown, mock: MockContext): Promise<ToolOutput> {
  const op = tool(path);
  const decoded = Schema.decodeUnknownSync(op.input)(input);
  const exit = await Effect.runPromiseExit(op.run(contextFor(op, mock), decoded));
  if (exit._tag === "Success") return decodeOutput(path, exit.value) as ToolOutput;
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail" || reason._tag === "Die");
  if (failure === undefined) throw new Error("operation was interrupted");
  throw failure._tag === "Fail" ? failure.error : failure.defect;
}

/** Run a tool and return what it threw. Fails the test if it succeeded. */
export async function runError(path: string, input: unknown, mock: MockContext): Promise<Error> {
  try {
    await run(path, input, mock);
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`threw a non-Error: ${String(error)}`);
  }
  throw new Error(`${path} succeeded but was expected to fail`);
}

/** Decode-time rejection: the host refuses the input before the handler runs. */
export function rejectsInput(path: string, input: unknown): boolean {
  try {
    decodeInput(path, input);
    return false;
  } catch {
    return true;
  }
}

/** Run a handler with raw input, skipping schema decoding, to test the handler's own validation. */
export async function runUndecoded(path: string, input: unknown, mock: MockContext): Promise<Error> {
  const exit = await Effect.runPromiseExit(tool(path).run(contextFor(tool(path), mock), input));
  if (exit._tag === "Success") throw new Error(`${path} accepted undecoded input it should refuse`);
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail" || reason._tag === "Die");
  if (failure === undefined) throw new Error("operation was interrupted");
  const error = failure._tag === "Fail" ? failure.error : failure.defect;
  if (!(error instanceof Error)) throw new Error(`threw a non-Error: ${String(error)}`);
  return error;
}

/** The JSON Schema a tool publishes for its input. */
export function inputJsonSchema(path: string): Record<string, unknown> {
  const input = tool(path).input as unknown as Record<symbol, unknown>;
  const symbol = Object.getOwnPropertySymbols(input).find((s) => String(s) === "Symbol(apps.JsonSchemaDocument)");
  if (symbol !== undefined) return input[symbol] as Record<string, unknown>;
  return Schema.toJsonSchemaDocument(tool(path).input as never).schema as Record<string, unknown>;
}

/** Every property name that appears anywhere in a JSON Schema document. */
export function propertyNames(schema: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(schema)) {
    for (const element of schema) propertyNames(element, out);
  } else if (typeof schema === "object" && schema !== null) {
    const record = schema as Record<string, unknown>;
    const properties = record.properties;
    if (typeof properties === "object" && properties !== null) {
      for (const key of Object.keys(properties)) out.add(key);
    }
    for (const value of Object.values(record)) propertyNames(value, out);
  }
  return out;
}
