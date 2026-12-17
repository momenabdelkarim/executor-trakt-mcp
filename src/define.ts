/**
 * The three kinds of tool this app publishes, and their approval policy:
 *
 * - `readTool`: a query. No approval rule.
 * - `writeTool`: a routine write (check-in, add to watchlist/history/ratings/list, create list,
 *   hide/unhide a recommendation). Explicit `never()`: runs without asking.
 * - `destructiveTool`: a removal. `always()`: every call returns `"user-approval"`, so Executor
 *   pauses for a person, given an approval mode that prompts (see the README).
 *
 * Annotations are advisory hints for MCP clients; the approval rule is what Executor enforces.
 */
import { mutation, query, type Schema } from "apps";
import { always, never } from "apps/operations/approval";
import type { TraktMutationContext, TraktQueryContext } from "./requirements.js";
import { toolResultSchema, type ToolResult } from "./sanitize.js";

export interface ToolSpec<Input> {
  readonly title: string;
  readonly description: string;
  readonly input: Schema<Input, boolean>;
}

/** A read-only Trakt call. */
export function readTool<Input>(
  spec: ToolSpec<Input>,
  run: (context: TraktQueryContext, input: Input) => Promise<ToolResult>,
) {
  return query<Input, ToolResult, TraktQueryContext>(
    {
      title: spec.title,
      description: spec.description,
      input: spec.input,
      output: toolResultSchema,
      annotations: { title: spec.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    run,
  );
}

/** A routine, additive write that runs without approval. */
export function writeTool<Input>(
  spec: ToolSpec<Input> & { readonly idempotent?: boolean },
  run: (context: TraktMutationContext, input: Input) => Promise<ToolResult>,
) {
  return mutation<Input, ToolResult, TraktMutationContext>(
    {
      title: spec.title,
      description: spec.description,
      input: spec.input,
      output: toolResultSchema,
      approval: never<Input>(),
      annotations: {
        title: spec.title,
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: spec.idempotent ?? false,
        openWorldHint: true,
      },
    },
    run,
  );
}

/** A removal. Every call requires a person's approval. */
export function destructiveTool<Input>(
  spec: ToolSpec<Input>,
  run: (context: TraktMutationContext, input: Input) => Promise<ToolResult>,
) {
  return mutation<Input, ToolResult, TraktMutationContext>(
    {
      title: spec.title,
      description: `${spec.description} Requires your approval on every call.`,
      input: spec.input,
      output: toolResultSchema,
      approval: always<Input>(),
      annotations: {
        title: spec.title,
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    run,
  );
}
