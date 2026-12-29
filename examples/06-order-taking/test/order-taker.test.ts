import { createRuntime, MemoryStore, type Runtime } from "@kuralle-agents/core";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";
import { speakToolReplies } from "../src/one-call.js";
import { EMPTY_ORDER, type Line, type Order } from "../src/order.js";
import { orderTaker, type OrderBook } from "../src/order-taker.js";

const COFFEE: Line = { product: "coffee", choice: "beans, 1 kilo", quantity: 1 };
const FETA: Line = { product: "feta", choice: "200 grams", quantity: 1 };
const READ_BACK = "Let me read that back. Coffee, beans, 1 kilo. Feta cheese, 200 grams. That is 22 dollars 10 for Ann. Shall I place the order?";

type ToolCall = { readonly tool: string; readonly input: object };
type Step = ToolCall | readonly ToolCall[];

const checkOut: ToolCall = { tool: "check_out", input: { name: "Ann" } };

function modelThatSays(steps: Step[]) {
  return new MockLanguageModelV4({
    doStream: async () => {
      const step = steps.shift();
      if (!step) throw new Error("The model was asked once too often");
      const calls = [step].flat() as readonly ToolCall[];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...calls.flatMap(({ tool, input }, index) => [
              { type: "tool-input-start" as const, id: `call-${String(index)}`, toolName: tool },
              { type: "tool-input-end" as const, id: `call-${String(index)}` },
              { type: "tool-call" as const, toolCallId: `call-${String(index)}`, toolName: tool, input: JSON.stringify(input) },
            ]),
            {
              type: "finish" as const,
              finishReason: { unified: "tool-calls" as const, raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            },
          ],
        }),
      };
    },
  });
}

function shop({ lines, steps, agrees = true }: { lines: readonly Line[]; steps: Step[]; agrees?: boolean }) {
  let current: Order = { lines, questions: [] };
  let hasHungUp = false;
  const placed: { lines: readonly Line[]; name: string }[] = [];
  const book: OrderBook = {
    order: () => current,
    save: (changed) => {
      current = changed;
    },
    place: (ordered, name) => {
      placed.push({ lines: ordered, name });
      current = EMPTY_ORDER;
      return { number: "4821" };
    },
    agreed: async () => agrees,
    handOver: () => "One moment.",
    hangUp: () => {
      hasHungUp = true;
    },
  };
  const runtime: Runtime = createRuntime({
    agents: [orderTaker({ model: speakToolReplies(modelThatSays(steps), { change_order: ["Okay."] }), book })],
    defaultAgentId: "order-taker",
    sessionStore: new MemoryStore(),
  });
  let turn = 0;
  return {
    runtime,
    placed,
    lines: () => current.lines,
    hasHungUp: () => hasHungUp,
    say: async (input: string) => (await runtime.run({ sessionId: "caller", input, turnId: String(++turn) })).text,
    hearsOnly: (heard: string) => runtime.correctTurn("caller", String(turn), { received: [heard], cutShort: true }),
  };
}

describe("taking an order", () => {
  it("answers after one model call when the change is fine", async () => {
    const { say, lines } = shop({
      lines: [],
      steps: [{ tool: "change_order", input: { changes: [{ product: "feta", options: [], quantity: 1, otherSizes: "keep" }] } }],
    });
    expect(await say("Some feta please.")).toBe("Okay. Feta cheese, 200 grams. Anything else?");
    expect(lines()).toEqual([FETA]);
  });

  it.each(["null", "5 kilo bag"])("takes a boxed product when the model calls its unit %j", async (unit) => {
    const change = { product: "basmati-rice", options: ["5 kilo bag"], quantity: 1, unit, otherSizes: "keep" };
    const { say, lines } = shop({ lines: [], steps: [{ tool: "change_order", input: { changes: [change] } }] });
    expect(await say("A five kilo bag of basmati rice")).toBe("Okay. Basmati rice, 5 kilo bag. Anything else?");
    expect(lines()).toEqual([{ product: "basmati-rice", choice: "5 kilo bag", quantity: 1 }]);
  });

  it("asks for the weight when the model names no known unit", async () => {
    const change = { product: "chicken-breast", options: [], quantity: 2, unit: "packs", otherSizes: "keep" };
    const { say, lines } = shop({ lines: [], steps: [{ tool: "change_order", input: { changes: [change] } }] });
    expect(await say("Two packs of chicken breast")).toContain("How many kilos would you like?");
    expect(lines()).toEqual([]);
  });

  it("does not ask for more when the caller finishes in the same breath", async () => {
    const { say } = shop({ lines: [COFFEE], steps: [[{ tool: "change_order", input: { changes: [{ product: "feta", options: [], quantity: 1, otherSizes: "keep" }] } }, checkOut]] });
    expect(await say("And some feta. That's all, I'm Ann.")).toBe(`Okay. Feta cheese, 200 grams. ${READ_BACK}`);
  });

  it("asks for what is missing", async () => {
    const { say, lines } = shop({
      lines: [],
      steps: [{ tool: "change_order", input: { changes: [{ product: "lemons", options: [], quantity: 1, otherSizes: "keep" }] } }],
    });
    expect(await say("Lemons.")).toBe("Okay. Which lemons would you like, single or net of 5?");
    expect(lines()).toEqual([]);
  });

  it("asks again when the model names no change", async () => {
    const { say, lines } = shop({ lines: [COFFEE], steps: [{ tool: "change_order", input: {} }] });
    expect(await say("Some feta.")).toBe("Okay. Sorry, I didn't get that. Could you say it again?");
    expect(lines()).toEqual([COFFEE]);
  });

  it("can answer a question without changing the order", async () => {
    const { say, lines } = shop({ lines: [COFFEE], steps: [{ tool: "change_order", input: { answer: "Feta is 3 dollars 20." } }] });
    expect(await say("How much is feta?")).toBe("Okay. Feta is 3 dollars 20. Anything else?");
    expect(lines()).toEqual([COFFEE]);
  });

  it("does not hang up on an order that is not placed", async () => {
    const hangUp: Step = { tool: "hang_up", input: {} };
    const { say, hasHungUp } = shop({ lines: [FETA], steps: [hangUp] });
    expect(await say("Bye.")).toContain("not placed yet");
    expect(hasHungUp()).toBe(false);
  });
});

describe("placing an order", () => {
  it("reads it back first, and places it once the caller agrees", async () => {
    const { say, placed } = shop({ lines: [COFFEE, FETA], steps: [checkOut, checkOut] });
    expect(await say("That's all. I'm Ann.")).toBe(READ_BACK);
    expect(placed).toEqual([]);
    expect(await say("Yes please.")).toContain("Your number is 4821");
    expect(placed).toEqual([{ lines: [COFFEE, FETA], name: "Ann" }]);
  });

  it("does not place it when the caller has not agreed", async () => {
    const { say, placed } = shop({ lines: [COFFEE, FETA], steps: [checkOut, checkOut], agrees: false });
    await say("That's all. I'm Ann.");
    expect(await say("Hmm, is that the small feta?")).toBe("What should I change?");
    expect(placed).toEqual([]);
  });

  it("reads out only what an interrupted caller has not heard", async () => {
    const { say, hearsOnly, placed } = shop({ lines: [COFFEE, FETA], steps: [checkOut, checkOut, checkOut] });
    await say("That's all. I'm Ann.");
    await hearsOnly("Let me read that back. Coffee, beans, 1 kilo. 1 feta");
    expect(await say("Yes yes.")).toBe("Feta cheese, 200 grams. That is 22 dollars 10 for Ann. Shall I place the order?");
    expect(placed).toEqual([]);
    await say("Yes.");
    expect(placed).toHaveLength(1);
  });

  it("reads out everything at the end, also what it repeated while taking the order", async () => {
    const { say } = shop({
      lines: [COFFEE],
      steps: [{ tool: "change_order", input: { changes: [{ product: "feta", options: [], quantity: 1, otherSizes: "keep" }] } }, checkOut],
    });
    await say("And some feta.");
    expect(await say("That's all. I'm Ann.")).toBe(READ_BACK);
  });

  it("does not read everything again after a change the caller has just heard", async () => {
    const { say } = shop({
      lines: [COFFEE, FETA],
      steps: [checkOut, { tool: "change_order", input: { changes: [{ product: "feta", options: [], quantity: 2, otherSizes: "keep" }] } }, checkOut],
    });
    await say("That's all. I'm Ann.");
    await say("Make it two feta.");
    expect(await say("That's all.")).toBe("That is 25 dollars 30 for Ann. Shall I place the order?");
  });

  it("asks for a name", async () => {
    const { say } = shop({ lines: [COFFEE], steps: [{ tool: "check_out", input: { name: null } }] });
    expect(await say("That's all.")).toBe("What name is the order for?");
  });
});
