import { createRuntime, defineAgent, MemoryStore, type AgentConfig, type HarnessConfig, type Runtime } from "@kuralle-agents/core";
import { ReasoningBridge, type ReasoningBridgeOptions } from "@kuralle-syrinx/aisdk";
import { Route, VoiceAgentSession, type VoicePacket } from "@kuralle-syrinx/core";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { fromKuralleRuntime, type FromKuralleRuntimeOptions } from "../index.js";

const SESSION_ID = "caller";
const WORD_MS = 300;
const USAGE = {
  inputTokens: { total: 10, noCache: 7, cacheRead: 3, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

export interface ModelReply {
  readonly text?: string;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  readonly msPerWord?: number;
  readonly error?: Error;
}

interface Message {
  readonly role: string;
  readonly content: unknown;
}

type ModelStream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
type ModelChunk = ModelStream extends ReadableStream<infer Chunk> ? Chunk : never;

function describeMessage({ role, content }: Message): string {
  if (typeof content === "string") return `${role}: ${content}`;
  const parts = content as ReadonlyArray<{ type: string; text?: string; toolName?: string }>;
  return `${role}: ${parts.map((part) => part.text ?? `[${part.type} ${part.toolName ?? ""}]`).join("")}`;
}

const conversationOf = (messages: readonly Message[]): string[] =>
  messages.filter(({ role }) => role !== "system").map(describeMessage);

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function kuralle(
  replies: readonly ModelReply[],
  agent: Partial<AgentConfig> = {},
  config: Partial<HarnessConfig> = {},
) {
  const prompts: string[][] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const reply = replies[Math.min(prompts.length, replies.length - 1)]!;
      prompts.push(conversationOf(prompt));
      if (reply.error) throw reply.error;
      const spoken: ModelChunk[] = [
        { type: "text-start", id: "t" },
        ...(reply.text ?? "").split(/(?<= )/).map((delta): ModelChunk => ({ type: "text-delta", id: "t", delta })),
        { type: "text-end", id: "t" },
      ];
      const call: ModelChunk = {
        type: "tool-call",
        toolCallId: `call-${String(prompts.length)}`,
        toolName: reply.tool ?? "",
        input: JSON.stringify(reply.args ?? {}),
      };
      return {
        stream: simulateReadableStream<ModelChunk>({
          chunks: [
            { type: "stream-start", warnings: [] },
            ...(reply.tool ? [call] : spoken),
            { type: "finish", finishReason: { unified: reply.tool ? "tool-calls" : "stop", raw: undefined }, usage: USAGE },
          ],
          initialDelayInMs: 0,
          chunkDelayInMs: reply.msPerWord ?? 0,
        }),
      };
    },
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: "desk", instructions: "Help the caller.", model, ...agent })],
    defaultAgentId: "desk",
    sessionStore: new MemoryStore(),
    ...config,
  });
  return {
    runtime,
    prompts,
    chat: async (input: string) => {
      await runtime.run({ sessionId: SESSION_ID, input });
    },
    saved: async () => conversationOf((await runtime.getRunStore(SESSION_ID).getRunState(SESSION_ID))?.messages ?? []),
  };
}

export async function startCall(
  runtime: Runtime,
  options: { bridge?: ReasoningBridgeOptions; reasoner?: Partial<FromKuralleRuntimeOptions> } = {},
) {
  const session = new VoiceAgentSession({ plugins: { bridge: {}, tts: {} } });
  const reasoner = fromKuralleRuntime(runtime, { sessionId: SESSION_ID, ...options.reasoner });
  session.registerPlugin("bridge", new ReasoningBridge(reasoner, options.bridge));
  session.registerPlugin("tts", { initialize: async () => undefined, close: async () => undefined });
  await session.start();

  const written = new Map<string, string>();
  const wordsOf = (turnId: string): string[] => (written.get(turnId) ?? "").split(/\s+/).filter(Boolean);
  session.bus.on("llm.delta", (packet) => {
    const { contextId, text } = packet as VoicePacket & { text: string };
    written.set(contextId, (written.get(contextId) ?? "") + text);
  });
  const until = (kind: string, turnId: string, isReached: () => boolean = () => true) =>
    new Promise<void>((resolve) => {
      const stop = session.bus.on(kind, (packet) => {
        if ((packet as VoicePacket).contextId !== turnId || !isReached()) return;
        stop();
        setTimeout(resolve, 0);
      });
    });
  const push = (route: Route, kind: string, contextId: string, fields: Record<string, unknown> = {}) =>
    session.bus.push(route, { kind, contextId, timestampMs: Date.now(), ...fields } as VoicePacket);

  return {
    written: (turnId: string) => written.get(turnId) ?? "",
    heard: () => session.committedTranscript().map(({ role, text }) => `${role}: ${text}`),
    draft: async (turnId: string, text: string) => {
      push(Route.Main, "eos.interim", turnId, { text });
      await pause(40);
    },
    takeBackDraft: async (turnId: string) => {
      push(Route.Main, "eos.retracted", turnId);
      await pause(10);
    },
    say: async (turnId: string, text: string, untilWords?: number) => {
      const isAnswered =
        untilWords === undefined
          ? until("llm.done", turnId)
          : until("llm.delta", turnId, () => wordsOf(turnId).length >= untilWords);
      push(Route.Main, "stt.result", turnId, { text, confidence: 1 });
      push(Route.Main, "eos.turn_complete", turnId, { text, transcripts: [] });
      await isAnswered;
    },
    agentSays: async (contextId: string, text: string) => {
      const isWritten = until("llm.done", contextId);
      push(Route.Main, "llm.delta", contextId, { text });
      push(Route.Main, "llm.done", contextId, { text });
      await isWritten;
    },
    listen: async (turnId: string, wordCount?: number) => {
      const words = wordsOf(turnId);
      const endMs = WORD_MS * words.length;
      const isPlayed = until("tts.playout_progress", turnId);
      push(Route.Main, "tts.word_timestamps", turnId, {
        words: words.map((word, index) => ({ word, startMs: index * WORD_MS, endMs: (index + 1) * WORD_MS })),
      });
      push(Route.Media, "tts.audio", turnId, { audio: new Uint8Array(32 * endMs), sampleRateHz: 16_000 });
      push(Route.Main, "tts.end", turnId);
      push(Route.Main, "tts.playout_progress", turnId, {
        playedOutMs: wordCount === undefined ? endMs : WORD_MS * wordCount,
        complete: wordCount === undefined,
      });
      await isPlayed;
    },
    interrupt: async (turnId: string) => {
      push(Route.Critical, "interrupt.detected", turnId, { source: "vad" });
      await pause(20);
    },
    hangUp: () => session.close(),
  };
}
