import type { HitlInterrupt, RunOptions, RunStore, StreamPart, TurnHandle } from "@kuralle-agents/core";
import type { Reasoner, ReasonerTurn, ReasonerUsage, ReasoningPart } from "@kuralle-syrinx/core";
import { categorizeLlmError, isRecoverable } from "@kuralle-syrinx/core";
import { HeardConversation, type FinishedToolCall } from "./heard-conversation.js";

export interface KuralleRuntimeLike {
  run(opts: Pick<RunOptions, "input" | "sessionId" | "userId" | "agentId" | "abortSignal" | "historyDelta">): TurnHandle;
  getSession(sessionId: string): Promise<unknown>;
  getRunStore(sessionId: string): Pick<RunStore, "getRunState" | "putRunState">;
}

export interface FromKuralleRuntimeOptions {
  readonly sessionId: string;
  readonly userId?: string;
  readonly agentId?: string;
  readonly prepare?: Reasoner["prepare"];
  readonly approvalMessage?: string | ((interrupt: HitlInterrupt) => string);
}

const DEFAULT_APPROVAL_MESSAGE = "I need someone on the team to approve that first.";

export function fromKuralleRuntime(runtime: KuralleRuntimeLike, opts: FromKuralleRuntimeOptions): Reasoner {
  const conversation = new HeardConversation(runtime, opts.sessionId);
  let previousTurn: Promise<unknown> = Promise.resolve();

  async function* stream(turn: ReasonerTurn): AsyncGenerator<ReasoningPart> {
    if (turn.confirmed) await Promise.race([turn.confirmed, aborted(turn.signal)]);
    await previousTurn;
    if (turn.signal.aborted) return;
    const unsaved = await conversation.open(turn);
    if (turn.signal.aborted) return;
    const handle = runtime.run({
      sessionId: opts.sessionId,
      userId: opts.userId,
      agentId: opts.agentId,
      abortSignal: turn.signal,
      ...(turn.userText ? { input: turn.userText } : {}),
      ...(unsaved.length > 0 ? { historyDelta: unsaved } : {}),
    });
    const { events, finished } = follow(handle, (call) => conversation.finishedTool(call));
    previousTurn = finished;
    for await (const part of readTurn(handle, events, turn.signal, opts)) {
      if (part.type === "finish") conversation.answered();
      yield part;
    }
  }

  return {
    prepare: opts.prepare,
    stream,
    settle: async (heard) => {
      await previousTurn;
      await conversation.settle(heard);
    },
  };
}

async function* readTurn(
  handle: TurnHandle,
  events: AsyncIterable<StreamPart>,
  signal: AbortSignal,
  opts: FromKuralleRuntimeOptions,
): AsyncGenerator<ReasoningPart> {
  let text = "";
  let unansweredError: Error | undefined;
  for await (const { type, payload } of events) {
    if (signal.aborted) return;
    switch (type) {
      case "text-delta":
        text += payload.delta;
        if (payload.delta.trim()) unansweredError = undefined;
        yield { type: "text-delta", text: payload.delta };
        break;
      case "tool-call":
        yield {
          type: "tool-call",
          toolId: payload.toolCallId ?? "",
          toolName: payload.toolName,
          args: (payload.args ?? {}) as Record<string, unknown>,
        };
        break;
      case "tool-result":
        if (payload.preliminary) break;
        yield {
          type: "tool-result",
          toolId: payload.toolCallId ?? "",
          toolName: payload.toolName,
          result: typeof payload.result === "string" ? payload.result : (JSON.stringify(payload.result) ?? ""),
        };
        break;
      case "error":
        unansweredError = new Error(payload.error);
        break;
      case "paused":
        yield {
          type: "suspended",
          runId: opts.sessionId,
          prompt: approvalMessage(payload.interrupt, opts.approvalMessage),
          payload,
        };
        return;
      case "safety-blocked":
        yield { type: "blocked", userFacingMessage: payload.userFacingMessage, payload };
        return;
      case "knowledge-search":
        yield { type: "stage-timing", stage: "retrieval", durationMs: payload.latencyMs };
        yield { type: "control", name: type, payload };
        break;
      case "done": {
        const failure = (await turnFailure(handle)) ?? unansweredError;
        if (signal.aborted) return;
        yield failure
          ? toErrorPart(failure)
          : { type: "finish", reason: "stop", text, ...(payload.usage ? { usage: toUsage(payload.usage) } : {}) };
        return;
      }
      default:
        yield { type: "control", name: type, payload };
    }
  }
  if (signal.aborted) return;
  yield toErrorPart((await turnFailure(handle)) ?? unansweredError ?? new Error("Kuralle stream ended without a done part"));
}

function follow(
  handle: TurnHandle,
  onToolFinished: (call: FinishedToolCall) => void,
): { readonly events: AsyncIterable<StreamPart>; readonly finished: Promise<unknown> } {
  const unread: StreamPart[] = [];
  const toolInputs = new Map<string, unknown>();
  let ended = false;
  let failure: unknown;
  let wake = (): void => undefined;

  const noteTool = ({ type, payload }: StreamPart): void => {
    if (type === "tool-call" && payload.toolCallId && !payload.imperative) {
      toolInputs.set(payload.toolCallId, payload.args);
    }
    if (type === "tool-result" && payload.toolCallId && !payload.preliminary && toolInputs.has(payload.toolCallId)) {
      const { toolCallId, toolName, result } = payload;
      onToolFinished({ toolCallId, toolName, input: toolInputs.get(toolCallId), result });
    }
  };

  const readAll = async (): Promise<void> => {
    try {
      for await (const part of handle.events) {
        noteTool(part);
        unread.push(part);
        wake();
      }
    } catch (err) {
      failure = err;
    }
    ended = true;
    wake();
  };

  async function* events(): AsyncGenerator<StreamPart> {
    for (;;) {
      for (let part = unread.shift(); part; part = unread.shift()) yield part;
      if (ended) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    if (failure) throw failure;
  }

  return { events: events(), finished: readAll().then(() => turnFailure(handle)) };
}

function approvalMessage(interrupt: HitlInterrupt, message: FromKuralleRuntimeOptions["approvalMessage"]): string {
  return typeof message === "function" ? message(interrupt) : (message ?? DEFAULT_APPROVAL_MESSAGE);
}

function toUsage({
  inputTokens,
  outputTokens,
  cacheReadTokens,
}: NonNullable<Extract<StreamPart, { type: "done" }>["payload"]["usage"]>): ReasonerUsage {
  return { inputTokens, outputTokens, cachedInputTokens: cacheReadTokens };
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

function turnFailure(handle: TurnHandle): Promise<Error | undefined> {
  return handle.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

function toErrorPart(cause: Error): ReasoningPart {
  return { type: "error", cause, recoverable: isRecoverable(categorizeLlmError(cause)) };
}
