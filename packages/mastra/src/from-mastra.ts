import type { Reasoner, ReasonerTurn, ReasonerMessage, ReasoningPart, ToolInterruptionOptions } from "@kuralle-syrinx/core";
import { categorizeLlmError, finishStartedTools, isRecoverable } from "@kuralle-syrinx/core";

type MastraStreamOutput = { readonly runId: string; readonly fullStream: AsyncIterable<MastraChunk> };

export interface MastraAgentLike {
  stream(
    messages: MastraMessage[],
    options?: { abortSignal?: AbortSignal },
  ): Promise<MastraStreamOutput>;
  resumeStream(
    resumeData: unknown,
    options: { runId: string; toolCallId?: string; abortSignal?: AbortSignal },
  ): Promise<MastraStreamOutput>;
}

export interface MastraChunk {
  readonly type: string;
  readonly payload?: unknown;
}

type MastraMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: [{ type: "tool-call"; toolCallId: string; toolName: string; input: unknown }] }
  | {
      role: "tool";
      content: [{ type: "tool-result"; toolCallId: string; toolName: string; output: { type: "text"; value: string } }];
    };

export function fromMastraAgent(agent: MastraAgentLike, options?: ToolInterruptionOptions): Reasoner {
  return {
    stream: (turn) => finishStartedTools(turn, (open) => streamFromMastra(agent, open), options),
  };
}

function toMastraMessage(message: ReasonerMessage): MastraMessage {
  const { role, content, toolCallId = "", toolName = "", toolArgs = {} } = message;
  if (role === "tool") {
    return { role, content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value: content } }] };
  }
  if (role === "assistant" && toolCallId) {
    return { role, content: [{ type: "tool-call", toolCallId, toolName, input: toolArgs }] };
  }
  return { role, content };
}

function buildMessages(turn: ReasonerTurn): MastraMessage[] {
  return [
    ...turn.messages.map(toMastraMessage),
    { role: "user", content: turn.userText },
  ];
}

async function* streamFromMastra(
  agent: MastraAgentLike,
  turn: ReasonerTurn,
): AsyncGenerator<ReasoningPart> {
  const out = turn.resume
    ? await agent.resumeStream(turn.resume.data, {
        runId: turn.resume.runId,
        abortSignal: turn.signal,
      })
    : await agent.stream(buildMessages(turn), { abortSignal: turn.signal });
  let acc = "";
  for await (const chunk of out.fullStream) {
    if (turn.signal.aborted) return;
    const payload = toRecord(chunk.payload);
    switch (chunk.type) {
      case "text-delta": {
        const t = String(payload.text ?? "");
        acc += t;
        yield { type: "text-delta", text: t };
        break;
      }
      case "tool-call":
        yield {
          type: "tool-call",
          toolId: String(payload.toolCallId ?? ""),
          toolName: String(payload.toolName ?? ""),
          args: toRecord(payload.args),
        };
        break;
      case "tool-result":
        yield {
          type: "tool-result",
          toolId: String(payload.toolCallId ?? ""),
          toolName: String(payload.toolName ?? ""),
          result: stringifyResult(payload.result),
        };
        break;
      case "error":
        yield toErrorPart(payload.error);
        return;
      case "finish": {
        const reason = payload.stepResult as { reason?: string } | undefined;
        const finishReason = reason?.reason;
        if (finishReason === "stop" || finishReason === "tool-calls" || finishReason === "length") {
          yield {
            type: "finish",
            reason: finishReason === "tool-calls" ? "tool" : finishReason,
            text: acc,
          };
          return;
        }
        yield toErrorPart(
          new Error(`Mastra provider did not complete normally: ${String(finishReason)}`),
        );
        return;
      }
      case "tool-call-suspended": {
        const sp = payload.suspendPayload as Record<string, unknown> | undefined;
        const prompt =
          typeof sp?.["message"] === "string"
            ? (sp["message"] as string)
            : typeof sp?.["prompt"] === "string"
              ? (sp["prompt"] as string)
              : undefined;
        yield {
          type: "suspended",
          runId: out.runId,
          prompt,
          payload: payload.suspendPayload,
        };
        return;
      }
      default:
        break;
    }
  }
  yield toErrorPart(new Error("Mastra stream ended without a finish chunk"));
}

function toErrorPart(error: unknown): ReasoningPart {
  const cause = error instanceof Error ? error : new Error(String(error));
  return { type: "error", cause, recoverable: isRecoverable(categorizeLlmError(cause)) };
}

function stringifyResult(r: unknown): string {
  return typeof r === "string" ? r : JSON.stringify(r);
}

function toRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}
