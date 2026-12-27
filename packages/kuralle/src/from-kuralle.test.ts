import { defineTool } from "@kuralle-agents/core";
import type { ReasonerTurn, ReasoningPart } from "@kuralle-syrinx/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { kuralle, type ModelReply } from "./__tests__/voice-call.js";
import { fromKuralleRuntime } from "./index.js";

async function ask(agent: ReturnType<typeof kuralle>, turn: Partial<ReasonerTurn> = {}): Promise<ReasoningPart[]> {
  const reasoner = fromKuralleRuntime(agent.runtime, { sessionId: "caller" });
  const parts: ReasoningPart[] = [];
  const signal = new AbortController().signal;
  for await (const part of reasoner.stream({ userText: "Hi", messages: [], signal, ...turn })) parts.push(part);
  return parts;
}

const spoken = (parts: readonly ReasoningPart[]): string =>
  parts.map((part) => (part.type === "text-delta" ? part.text : "")).join("");

afterEach(() => vi.restoreAllMocks());

describe("fromKuralleRuntime", () => {
  it("streams the reply and reports the tokens it used", async () => {
    const parts = await ask(kuralle([{ text: "Hello there." }]));
    expect(spoken(parts)).toBe("Hello there.");
    expect(parts.at(-1)).toEqual({
      type: "finish",
      reason: "stop",
      text: "Hello there.",
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 },
    });
  });

  it("speaks a tool's interim line before its result", async () => {
    const lookup = defineTool({
      name: "lookup",
      description: "Look up an order",
      input: z.object({ id: z.string() }),
      interim: "One moment.",
      interimAfterMs: 0,
      execute: async ({ id }) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { id, status: "shipped" };
      },
    });
    const parts = await ask(kuralle([{ tool: "lookup", args: { id: "7" } }, { text: "Shipped." }], { tools: { lookup } }));
    const of = (type: string) => parts.findIndex((part) => part.type === type);
    expect(parts).toContainEqual({ type: "tool-call", toolId: "call-1", toolName: "lookup", args: { id: "7" } });
    expect(parts).toContainEqual({
      type: "tool-result",
      toolId: "call-1",
      toolName: "lookup",
      result: '{"id":"7","status":"shipped"}',
    });
    expect(spoken(parts.slice(0, of("tool-result")))).toBe("One moment.");
  });

  it("reports how long a knowledge search took", async () => {
    const retriever = { retrieve: async () => [{ id: "1", sourceId: "hours", text: "Open at nine.", score: 1 }] };
    const parts = await ask(kuralle([{ text: "Nine." }], { knowledge: { autoRetrieve: true } }, { knowledge: { retriever } }));
    expect(parts).toContainEqual({ type: "stage-timing", stage: "retrieval", durationMs: expect.any(Number) });
  });

  it.each([
    [402, "insufficient_quota", false],
    [429, "credit_balance_exhausted", true],
  ])("ends the turn with the provider's error when it answers %i", async (statusCode, message, recoverable) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = Object.assign(new Error(message), { statusCode });
    const parts = await ask(kuralle([{ error } satisfies ModelReply]));
    expect(parts.at(-1)).toMatchObject({ type: "error", recoverable });
    expect((parts.at(-1) as { cause: Error }).cause.message).toContain(message);
  });

  it("gives a new Kuralle session the history it is handed", async () => {
    const agent = kuralle([{ text: "Hi Ana." }]);
    await ask(agent, {
      userText: "Who am I?",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "I am Ana." },
        { role: "assistant", content: "Welcome." },
      ],
    });
    expect(agent.prompts).toEqual([["user: I am Ana.", "assistant: Welcome.", "user: Who am I?"]]);
  });

  it("leaves a saved Kuralle session alone when turns carry no identity", async () => {
    const agent = kuralle([{ text: "Welcome." }, { text: "Ana." }]);
    await agent.chat("I am Ana.");
    await ask(agent, { userText: "Who am I?", messages: [{ role: "user", content: "Something else." }] });
    expect(agent.prompts.at(-1)).toEqual(["user: I am Ana.", "assistant: Welcome.", "user: Who am I?"]);
  });

  it("does nothing for a turn that is already cancelled", async () => {
    const agent = kuralle([{ text: "Hello." }]);
    expect(await ask(agent, { signal: AbortSignal.abort() })).toEqual([]);
    expect(agent.prompts).toEqual([]);
  });
});
