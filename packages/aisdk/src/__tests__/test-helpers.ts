import {
  InMemoryReasonerSessionStore,
  PipelineBusImpl,
  Route,
  type Reasoner,
  type ReasonerMessage,
  type ReasonerTurn,
  type ReasoningPart,
} from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import type { FinishReason, TextStreamPart, ToolSet } from "ai";
import { fromStreamFactory } from "../from-ai-sdk.js";
import { ReasoningBridge, type AISDKStreamFactory, type ReasoningBridgeOptions } from "../index.js";

export interface SeenPacket {
  readonly kind: string;
  readonly contextId: string;
  readonly text?: string;
  readonly name?: string;
  readonly value?: string;
}

const ZERO_USAGE = {
  inputTokens: 0,
  inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  outputTokens: 0,
  outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
  totalTokens: 0,
};

const BASE_CONFIG = {
  api_key: "test-key",
  model: "gpt-test",
  system_prompt: "test",
  retry_max_attempts: 1,
  timeout_ms: 1000,
};

type StreamPart = TextStreamPart<ToolSet>;

export function textDelta(text: string): StreamPart {
  return { type: "text-delta", id: "0", text, providerMetadata: undefined } as StreamPart;
}

export function toolCall(toolCallId: string, toolName: string, input: Record<string, unknown>): StreamPart {
  return { type: "tool-call", toolCallId, toolName, input } as StreamPart;
}

export function toolResult(toolCallId: string, toolName: string, output: unknown): StreamPart {
  return { type: "tool-result", toolCallId, toolName, input: {}, output } as StreamPart;
}

export function finish(finishReason: FinishReason, rawFinishReason?: string): StreamPart {
  return {
    type: "finish",
    finishReason,
    rawFinishReason,
    totalUsage: ZERO_USAGE,
    usage: ZERO_USAGE,
    providerMetadata: undefined,
    response: {},
  } as StreamPart;
}

export function finishStep(finishReason: FinishReason, rawFinishReason?: string): StreamPart {
  return {
    type: "finish-step",
    finishReason,
    rawFinishReason,
    usage: ZERO_USAGE,
    providerMetadata: undefined,
    response: {},
  } as StreamPart;
}

export function streamOf(...parts: StreamPart[]): AISDKStreamFactory {
  return async function* () {
    yield* parts;
  };
}

export function reply(text: string): AISDKStreamFactory {
  return streamOf(textDelta(text), finish("stop"));
}

export function replyParts(...chunks: string[]): ReasoningPart[] {
  return [
    ...chunks.map((text): ReasoningPart => ({ type: "text-delta", text })),
    { type: "finish", reason: "stop", text: chunks.join("") },
  ];
}

export function scriptedReasoner(...replies: ReasoningPart[][]) {
  const turns: ReasonerTurn[] = [];
  const reasoner: Reasoner = {
    stream: (turn) => {
      const parts = replies[Math.min(turns.length, replies.length - 1)] ?? [];
      turns.push({ ...turn, messages: [...turn.messages] });
      return (async function* () {
        yield* parts;
      })();
    },
  };
  return { reasoner, turns };
}

export function sessionStore(sessionId: string, messages: ReasonerMessage[] = []): InMemoryReasonerSessionStore {
  const store = new InMemoryReasonerSessionStore();
  if (messages.length > 0) store.save(sessionId, messages);
  return store;
}

export async function openBridge(
  source: Reasoner | AISDKStreamFactory,
  options: ReasoningBridgeOptions = {},
  config: Record<string, unknown> = {},
) {
  const bridge = new ReasoningBridge(typeof source === "function" ? fromStreamFactory(source) : source, options);
  const packets: Array<{ route: Route; packet: SeenPacket }> = [];
  const bus = new PipelineBusImpl({
    onPacket: (route, packet) => packets.push({ route, packet: packet as SeenPacket }),
  });
  const drain = bus.start();
  await bridge.initialize(bus, { ...BASE_CONFIG, ...config });

  const of = (kind: string, contextId?: string) =>
    packets
      .map(({ packet }) => packet)
      .filter((packet) => packet.kind === kind && (contextId === undefined || packet.contextId === contextId));
  const metrics = (name: string) => of("metric.conversation").filter((packet) => packet.name === name);

  return {
    bridge,
    bus,
    packets,
    of,
    metrics,
    kinds: () => packets.map(({ packet }) => packet.kind),
    seen: (kind: string, contextId?: string) => waitFor(() => of(kind, contextId).length > 0),
    seenMetric: (name: string) => waitFor(() => metrics(name).length > 0),
    complete: (contextId: string, text: string) =>
      pushPacket(bus, "eos.turn_complete", contextId, { text, transcripts: [] }),
    interim: (contextId: string, text: string) => pushPacket(bus, "eos.interim", contextId, { text }),
    interrupt: (contextId: string) => pushPacket(bus, "interrupt.llm", contextId),
    close: async () => {
      bus.stop();
      await drain;
      await bridge.close();
    },
  };
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await pause(5);
  }
}
