import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import type { Decide } from "../index.js";

export interface Asked {
  readonly input: string;
  readonly questions: readonly string[];
}

type ModelStream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
type ModelChunk = ModelStream extends ReadableStream<infer Chunk> ? Chunk : never;

export interface ModelReply {
  readonly text?: string;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
}

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function decideWith(answers: Readonly<Partial<Record<string, number>>>, delayMs = 0) {
  const asked: Asked[] = [];
  const decide: Decide = async ({ input, questions }) => {
    asked.push({ input, questions: questions.map(({ name }) => name) });
    await pause(delayMs);
    return answers;
  };
  return { decide, asked };
}

export const failing: Decide = async () => {
  throw new Error("the decision model is down");
};

export const silent: Decide = () => new Promise(() => undefined);

export function scriptedModel(replies: readonly ModelReply[]) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const reply = replies[Math.min(prompts.length, replies.length - 1)] ?? {};
      prompts.push(JSON.stringify(prompt));
      const said: ModelChunk[] = reply.tool
        ? [
            {
              type: "tool-call",
              toolCallId: `call-${String(prompts.length)}`,
              toolName: reply.tool,
              input: JSON.stringify(reply.args ?? {}),
            },
          ]
        : [
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: reply.text ?? "" },
            { type: "text-end", id: "t" },
          ];
      return {
        stream: simulateReadableStream<ModelChunk>({
          chunks: [
            { type: "stream-start", warnings: [] },
            ...said,
            {
              type: "finish",
              finishReason: { unified: reply.tool ? "tool-calls" : "stop", raw: undefined },
              usage: USAGE,
            },
          ],
          initialDelayInMs: 0,
          chunkDelayInMs: 0,
        }),
      };
    },
  });
  return { model, prompts };
}
