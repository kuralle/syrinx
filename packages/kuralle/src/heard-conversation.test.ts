import { defineProcedure, defineTool } from "@kuralle-agents/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { kuralle, startCall } from "./__tests__/voice-call.js";

const HOURS = { text: "We open at nine and close at six." };
const OK = { text: "Sure thing." };

function bookTable(options: { needsApproval?: boolean } = {}) {
  const booked: string[] = [];
  const tool = defineTool({
    name: "book_table",
    description: "Book a table",
    input: z.object({}),
    ...options,
    execute: async () => {
      booked.push("B7");
      return { ref: "B7" };
    },
  });
  return { booked, tools: { book_table: tool } };
}

const BOOK = { tool: "book_table" };
const BOOKING_WORK = ["assistant: [tool-call book_table]", "tool: [tool-result book_table]"];

describe("the conversation Kuralle keeps of a call", () => {
  it("is what was said when nobody interrupts", async () => {
    const agent = kuralle([HOURS, OK]);
    const call = await startCall(agent.runtime);
    await call.say("t1", "When are you open?");
    await call.listen("t1");
    await call.say("t2", "Thanks.");
    await call.listen("t2");
    await call.hangUp();
    expect(await agent.saved()).toEqual([
      "user: When are you open?",
      "assistant: We open at nine and close at six.",
      "user: Thanks.",
      "assistant: Sure thing.",
    ]);
  });

  it.each([
    ["after the reply was written", HOURS, undefined],
    ["while the reply was still being written", { ...HOURS, msPerWord: 30 }, 4],
  ])("holds only the words the caller heard when they interrupt %s", async (_when, reply, untilWords) => {
    const agent = kuralle([reply, OK]);
    const call = await startCall(agent.runtime);
    await call.say("t1", "When are you open?", untilWords);
    await call.listen("t1", 2);
    await call.interrupt("t1");
    await call.say("t2", "And Sunday?");
    expect(agent.prompts.at(-1)).toEqual(["user: When are you open?", "assistant: We open", "user: And Sunday?"]);
    await call.hangUp();
  });

  it("drops a reply the caller spoke over before hearing any of it", async () => {
    const agent = kuralle([HOURS, OK]);
    const call = await startCall(agent.runtime);
    await call.say("t1", "My order is late.");
    await call.interrupt("t1");
    await call.say("t2", "It was due Tuesday.");
    expect(agent.prompts.at(-1)).toEqual(["user: My order is late.", "user: It was due Tuesday."]);
    await call.hangUp();
  });

  it.each([
    ["after hearing part of the answer", [BOOK, { text: "Booked, the reference is B7." }], undefined, 1, ["assistant: Booked,"]],
    ["before the answer was finished", [BOOK, { text: "Booked, the reference is B7.", msPerWord: 60 }], 1, 0, []],
  ])("remembers a tool that ran when the caller interrupts %s", async (_when, replies, untilWords, words, heard) => {
    const { tools, booked } = bookTable();
    const agent = kuralle([...replies, OK], { tools });
    const call = await startCall(agent.runtime);
    await call.say("t1", "Book a table.", untilWords);
    if (words > 0) await call.listen("t1", words);
    await call.interrupt("t1");
    await call.say("t2", "For four people.");
    expect(agent.prompts.at(-1)).toEqual(["user: Book a table.", ...BOOKING_WORK, ...heard, "user: For four people."]);
    expect(booked).toEqual(["B7"]);
    await call.hangUp();
  });

  it("is corrected when the caller hangs up, for the text chat that follows", async () => {
    const agent = kuralle([HOURS, OK]);
    const call = await startCall(agent.runtime);
    await call.say("t1", "When are you open?");
    await call.listen("t1", 4);
    await call.hangUp();
    await agent.chat("Are you open Sunday?");
    expect(agent.prompts.at(-1)).toEqual([
      "user: When are you open?",
      "assistant: We open at nine",
      "user: Are you open Sunday?",
    ]);
  });

  it("continues a text chat and includes what the agent said unprompted", async () => {
    const agent = kuralle([OK]);
    await agent.chat("Hi, I am Ana.");
    const call = await startCall(agent.runtime);
    await call.agentSays("greeting", "Hello again.");
    await call.listen("greeting");
    await call.say("t1", "Hold on.");
    await call.listen("t1");
    await call.agentSays("idle", "Are you still there?");
    await call.listen("idle");
    await call.say("t2", "Yes.");
    expect(agent.prompts.at(-1)).toEqual([
      "user: Hi, I am Ana.",
      "assistant: Sure thing.",
      "assistant: Hello again.",
      "user: Hold on.",
      "assistant: Sure thing.",
      "assistant: Are you still there?",
      "user: Yes.",
    ]);
    await call.hangUp();
  });
});

describe("a draft written before the caller has finished", () => {
  it("does not start a Kuralle turn, so a taken-back draft runs no tool", async () => {
    const { tools, booked } = bookTable();
    const agent = kuralle([OK], { tools });
    const call = await startCall(agent.runtime, { bridge: { speculative: true } });
    await call.draft("t1", "Book a table");
    await call.takeBackDraft("t1");
    await call.say("t1", "Book a table, no wait, don't.");
    expect(booked).toEqual([]);
    expect(agent.prompts).toEqual([["user: Book a table, no wait, don't."]]);
    await call.hangUp();
  });

  it("starts the turn once the caller has finished", async () => {
    const agent = kuralle([OK]);
    const call = await startCall(agent.runtime, { bridge: { speculative: true } });
    await call.draft("t1", "Thanks.");
    expect(agent.prompts).toEqual([]);
    await call.say("t1", "Thanks.");
    expect(call.written("t1")).toBe("Sure thing.");
    await call.hangUp();
  });
});

describe("a tool that needs staff approval", () => {
  it.each([
    [undefined, "I need someone on the team to approve that first."],
    ["Let me ask my manager.", "Let me ask my manager."],
  ])("speaks a sentence instead of Kuralle's signal name", async (approvalMessage, spoken) => {
    const { tools, booked } = bookTable({ needsApproval: true });
    const agent = kuralle([BOOK, OK], { tools });
    const call = await startCall(agent.runtime, { reasoner: { approvalMessage } });
    await call.say("t1", "Book a table.");
    expect(call.written("t1")).toBe(spoken);
    await call.listen("t1");
    await call.say("t2", "Okay.");
    expect(call.written("t2")).toBe("Sure thing.");
    expect(booked).toEqual([]);
    await call.hangUp();
  });
});

describe("an action that waits for the caller to confirm", () => {
  const booking = () => {
    const booked: unknown[] = [];
    const procedure = defineProcedure<{ day: string }>({
      id: "booking",
      description: "Book a table.",
      stateSchema: z.object({ day: z.string() }),
      instructions: "Read the day back and ask the caller to confirm.",
      actions: {
        submit: {
          description: "Book it.",
          requiresConfirmation: true,
          effect: "non_idempotent_write",
          execute: async ({ state }) => {
            booked.push(state);
            return { ok: true };
          },
        },
      },
    });
    const agent = kuralle(
      [
        { tool: "booking__update", args: { day: "Friday" } },
        { text: "A table on Friday. Shall I book it?" },
        { tool: "booking__submit" },
        OK,
      ],
      { procedures: [procedure] },
      { confirmationCheck: async () => true },
    );
    return { agent, booked };
  };

  it.each([
    ["runs after the caller heard the details", undefined, [{ day: "Friday" }]],
    ["runs when the caller answered over the end of the last word", 8, [{ day: "Friday" }]],
    ["stays locked when the caller cut the details short", 2, []],
    ["stays locked when the caller heard none of them", 0, []],
  ])("%s", async (_what, wordsHeard, expected) => {
    const { agent, booked } = booking();
    const call = await startCall(agent.runtime);
    await call.say("t1", "A table on Friday please.");
    if (wordsHeard !== 0) await call.listen("t1", wordsHeard);
    if (wordsHeard !== undefined) await call.interrupt("t1");
    await call.say("t2", "Yes.");
    expect(booked).toEqual(expected);
    await call.hangUp();
  });
});
