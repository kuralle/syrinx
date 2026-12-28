import { recentConversation, type SpokenMessage } from "./conversation.js";
import { findYes, guardsAbout, type Decide, type Guard } from "./decide.js";

export interface ToolLike {
  readonly execute?: (input: never, options: never) => unknown;
  readonly toModelOutput?: (options: never) => unknown;
}

export interface GuardToolsOptions<Name extends string = string> {
  readonly decide: Decide;
  readonly guards: readonly Guard[];
  readonly tools?: readonly Name[];
  readonly timeoutMs?: number;
  readonly onFailure?: "allow" | "block";
}

export interface BlockedToolResult {
  readonly blockedByGuardrail: true;
  readonly message: string;
}

interface ToolCallOptions {
  readonly messages?: readonly SpokenMessage[];
  readonly abortSignal?: AbortSignal;
}

const TOOL_CALL =
  "Judge the call of `tool` with `arguments`, which has not run yet. `conversation` is what was said before it.";

export function guardTools<T extends Record<string, ToolLike>>(
  tools: T,
  options: GuardToolsOptions<NoInfer<Extract<keyof T, string>>>,
): T {
  const guards = guardsAbout(TOOL_CALL, options.guards);
  for (const name of options.tools ?? []) {
    if (!tools[name]?.execute) throw new Error(`Cannot guard "${name}": there is no such tool with an execute function`);
  }
  const guarded = { ...tools };
  for (const name in guarded) {
    if (options.tools && !options.tools.includes(name)) continue;
    guarded[name] = guardTool(name, guarded[name], { ...options, guards });
  }
  return guarded;
}

function guardTool<T extends ToolLike>(name: string, tool: T, options: GuardToolsOptions): T {
  const execute = tool.execute?.bind(tool);
  if (!execute) return tool;
  const toModelOutput = tool.toModelOutput?.bind(tool);

  return {
    ...tool,
    execute: async (input: never, callOptions: never): Promise<unknown> => {
      const { messages = [], abortSignal }: ToolCallOptions = callOptions ?? {};
      const refusal = await refusalFor({ tool: name, arguments: input, conversation: recentConversation(messages) }, options, abortSignal);
      abortSignal?.throwIfAborted();
      return refusal ?? lastResult(execute(input, callOptions));
    },
    ...(toModelOutput && {
      toModelOutput: (result: never): unknown => {
        const { output }: { output?: unknown } = result;
        return isBlockedResult(output) ? { type: "text", value: output.message } : toModelOutput(result);
      },
    }),
  };
}

async function refusalFor(
  evidence: unknown,
  options: GuardToolsOptions,
  signal: AbortSignal | undefined,
): Promise<BlockedToolResult | undefined> {
  const { decide, guards, timeoutMs = 3_000, onFailure = "block" } = options;
  const finding = await findYes({ decide, questions: guards, evidence, timeoutMs, signal });
  if (finding.type === "yes") return blocked(finding.question.message);
  if (finding.type === "unknown" && onFailure === "block") return blocked("The safety check before this action failed.");
  return undefined;
}

const blocked = (reason: string): BlockedToolResult => ({
  blockedByGuardrail: true,
  message: `The action was not done. ${reason}`,
});

const isBlockedResult = (output: unknown): output is BlockedToolResult =>
  typeof output === "object" && output !== null && "blockedByGuardrail" in output && output.blockedByGuardrail === true;

async function lastResult(result: unknown): Promise<unknown> {
  if (!isAsyncIterable(result)) return result;
  let last: unknown;
  for await (const value of result) last = value;
  return last;
}

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value;
