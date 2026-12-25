import { describe, expect, it } from "vitest";

import type { Reasoner, ReasonerMessage, ReasonerTurn, ReasoningPart } from "./reasoner.js";

describe("Reasoner seam types", () => {
  it("reasoner_union_compile_guard", async () => {
    const turn: ReasonerTurn = {
      userText: "hi",
      messages: [{ role: "user", content: "hi" } satisfies ReasonerMessage],
      signal: new AbortController().signal,
    };
    const parts = [
      { type: "text-delta", text: "hello" },
      { type: "tool-call", toolId: "tool-1", toolName: "doThing", args: { input: 123 } },
      { type: "tool-result", toolId: "tool-1", toolName: "doThing", result: "ok" },
      { type: "suspended", runId: "run-1", toolId: "tool-1", prompt: "Pause for human-in-the-loop.", payload: { step: 3 } },
      { type: "error", cause: new Error("backend exploded"), recoverable: true },
      { type: "finish", reason: "stop", text: "done" },
    ] satisfies ReasoningPart[];
    const reasoner: Reasoner = {
      stream: async function* (_turn: ReasonerTurn): AsyncIterable<ReasoningPart> {
        yield* parts;
      },
    };

    const collected: ReasoningPart[] = [];
    for await (const part of reasoner.stream(turn)) collected.push(part);

    expect(collected).toEqual(parts);
  });
});
