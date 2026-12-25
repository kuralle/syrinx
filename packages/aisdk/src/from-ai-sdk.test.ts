import { describe, expect, it } from "vitest";
import type { TextStreamPart, ToolSet } from "ai";
import type { Reasoner, ReasonerTurn, ReasoningPart } from "@kuralle-syrinx/core";
import { finish, finishStep, streamOf, textDelta, toolCall, toolResult } from "./__tests__/test-helpers.js";
import { fromAiSdkAgent, fromStreamFactory, modelIdentity } from "./from-ai-sdk.js";

const FINISH_USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };

const sourcePart = (part: Record<string, unknown>) => part as unknown as TextStreamPart<ToolSet>;

function baseTurn(): ReasonerTurn {
  return {
    userText: "Hi",
    messages: [{ role: "system", content: "test" }],
    signal: new AbortController().signal,
  };
}

async function collect(reasoner: Reasoner): Promise<ReasoningPart[]> {
  const parts: ReasoningPart[] = [];
  for await (const part of reasoner.stream(baseTurn())) parts.push(part);
  return parts;
}

const collectFrom = (...parts: TextStreamPart<ToolSet>[]) => collect(fromStreamFactory(streamOf(...parts)));

describe("from-ai-sdk adapters", () => {
  it("maps happy path: deltas, tool-call, tool-result, finish:stop", async () => {
    const parts = await collectFrom(
      textDelta("Hello "),
      textDelta("world."),
      toolCall("tc-1", "get_weather", { city: "NYC" }),
      toolResult("tc-1", "get_weather", { temp: 72 }),
      finish("stop"),
    );

    expect(parts).toEqual([
      { type: "text-delta", text: "Hello " },
      { type: "text-delta", text: "world." },
      { type: "tool-call", toolId: "tc-1", toolName: "get_weather", args: { city: "NYC" } },
      { type: "tool-result", toolId: "tc-1", toolName: "get_weather", result: JSON.stringify({ temp: 72 }) },
      { type: "finish", reason: "stop", text: "Hello world.", usage: FINISH_USAGE },
    ]);
  });

  it.each([
    {
      name: "error part",
      source: [textDelta("partial"), sourcePart({ type: "error", error: new Error("provider failed") })],
      before: [{ type: "text-delta", text: "partial" }],
      cause: { message: "provider failed" },
      recoverable: { recoverable: false },
    },
    {
      name: "abort part (AbortError-named cause so downstream isAbortError guards swallow it)",
      source: [textDelta("partial"), sourcePart({ type: "abort", reason: "This operation was aborted" })],
      before: [{ type: "text-delta", text: "partial" }],
      cause: { name: "AbortError" },
    },
    {
      name: "tool-error part",
      source: [
        sourcePart({
          type: "tool-error",
          toolCallId: "tc-1",
          toolName: "broken_tool",
          input: {},
          error: new Error("tool exploded"),
        }),
      ],
      before: [],
      cause: { message: "tool exploded" },
    },
    {
      name: "finish-step(error)",
      source: [finishStep("error", "MALFORMED_FUNCTION_CALL")],
      before: [],
      cause: { message: "AI SDK provider step failed: error (MALFORMED_FUNCTION_CALL)" },
      recoverable: { recoverable: true },
    },
    {
      name: "stream ending without finish",
      source: [textDelta("no finish")],
      before: [{ type: "text-delta", text: "no finish" }],
      cause: { message: "AI SDK stream ended without a provider finish reason" },
    },
  ])("maps $name to terminal error", async ({ source, before, cause, recoverable }) => {
    const parts = await collectFrom(...source);
    const terminal = parts.at(-1);

    expect(parts.slice(0, -1)).toEqual(before);
    expect(terminal).toMatchObject({ type: "error", ...recoverable });
    expect((terminal as { cause: unknown }).cause).toBeInstanceOf(Error);
    expect((terminal as { cause: Error }).cause).toHaveProperty(...(Object.entries(cause)[0] as [string, string]));
  });

  it("extracts provider/model for cost attribution from a model object and a bare id", () => {
    const objectModel = { provider: "openai", modelId: "gpt-4.1-mini" } as never;
    expect(modelIdentity(objectModel)).toEqual({ provider: "openai", model: "gpt-4.1-mini" });

    expect(modelIdentity("openai/gpt-4.1-mini" as never)).toEqual({ model: "openai/gpt-4.1-mini" });
  });

  it("maps finish(length) to finish with accumulated text", async () => {
    expect(await collectFrom(textDelta("truncated"), finish("length", "MAX_TOKENS"))).toEqual([
      { type: "text-delta", text: "truncated" },
      { type: "finish", reason: "length", text: "truncated", usage: FINISH_USAGE },
    ]);
  });

  it("carries cached and reasoning token counts through finish usage", async () => {
    const totalUsage = {
      inputTokens: 9,
      inputTokenDetails: { noCacheTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 0 },
      outputTokens: 5,
      outputTokenDetails: { textTokens: 3, reasoningTokens: 2 },
      totalTokens: 14,
    };
    const usage = { inputTokens: 9, outputTokens: 5, totalTokens: 14, cachedInputTokens: 4, reasoningTokens: 2 };
    expect(await collectFrom(sourcePart({ ...finish("stop"), totalUsage }))).toEqual([
      { type: "finish", reason: "stop", text: "", usage },
    ]);
  });

  it("drops reasoning-delta and tool-input-start parts", async () => {
    const parts = await collectFrom(
      sourcePart({ type: "reasoning-delta", id: "r1", text: "thinking...", providerMetadata: undefined }),
      sourcePart({ type: "tool-input-start", id: "t1", toolName: "search", providerMetadata: undefined }),
      textDelta("answer"),
      finish("stop"),
    );

    expect(parts).toEqual([
      { type: "text-delta", text: "answer" },
      { type: "finish", reason: "stop", text: "answer", usage: FINISH_USAGE },
    ]);
  });

  it("yields first text-delta before source stream completes (no buffering)", async () => {
    let resolveGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const reasoner = fromStreamFactory(async function* () {
      yield textDelta("immediate");
      await gate;
    });

    const first = await reasoner.stream(baseTurn())[Symbol.asyncIterator]().next();

    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text-delta", text: "immediate" });
    resolveGate?.();
  });

  it("fromStreamFactory prewarm invokes factory with internal probe and drains terminal finish", async () => {
    let prewarmUserText: string | undefined;
    let prewarmMessageCount = 0;
    const reasoner = fromStreamFactory(async function* ({ userText, messages }) {
      prewarmUserText = userText;
      prewarmMessageCount = messages.length;
      yield finish("stop");
    });

    await reasoner.prewarm?.({ sessionId: "s1", seedMessages: [{ role: "system", content: "policy" }] });

    expect(prewarmUserText).toBe("\u200b");
    expect(prewarmMessageCount).toBe(2);
  });

  it("fromAiSdkAgent maps agent fullStream through the same table", async () => {
    const fullStream = streamOf(textDelta("From "), textDelta("agent"), finish("stop"));
    const agent = { stream: async () => ({ fullStream: fullStream({} as never) }) };

    expect(await collect(fromAiSdkAgent(agent))).toEqual([
      { type: "text-delta", text: "From " },
      { type: "text-delta", text: "agent" },
      { type: "finish", reason: "stop", text: "From agent", usage: FINISH_USAGE },
    ]);
  });
});
