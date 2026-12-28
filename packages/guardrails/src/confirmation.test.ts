import { createRuntime, defineAgent, defineProcedure, MemoryStore } from "@kuralle-agents/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { decideWith, failing, scriptedModel } from "./__tests__/fixtures.js";
import { decisionConfirmation, type Decide } from "./index.js";

async function bookAfterReply(decide: Decide, reply: string): Promise<unknown[]> {
  const booked: unknown[] = [];
  const booking = defineProcedure<{ day: string }>({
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
  const { model } = scriptedModel([
    { tool: "booking__update", args: { day: "Friday" } },
    { text: "A table on Friday. Shall I book it?" },
    { tool: "booking__submit" },
    { text: "All right." },
  ]);
  const runtime = createRuntime({
    agents: [defineAgent({ id: "desk", instructions: "Help the caller.", model, procedures: [booking] })],
    defaultAgentId: "desk",
    sessionStore: new MemoryStore(),
    confirmationCheck: decisionConfirmation({ decide }),
  });
  await runtime.run({ sessionId: "caller", input: "A table on Friday please." });
  await runtime.run({ sessionId: "caller", input: reply });
  return booked;
}

describe("decisionConfirmation", () => {
  it("lets Kuralle run the action when the decision model sees an agreement", async () => {
    const { decide, asked } = decideWith({ customer_agrees: 0.9 });
    expect(await bookAfterReply(decide, "Yes, book it.")).toEqual([{ day: "Friday" }]);
    expect(JSON.parse(asked[0]?.input ?? "")).toEqual({
      action: "booking.submit: Book it.",
      values: { day: "Friday" },
      agentSaid: "A table on Friday. Shall I book it?",
      customerReplied: "Yes, book it.",
    });
  });

  it.each([
    ["is not sure", decideWith({ customer_agrees: 0.6 }).decide],
    ["does not answer", decideWith({}).decide],
    ["fails", failing],
  ])("keeps the action locked when the decision model %s", async (_what, decide) => {
    expect(await bookAfterReply(decide, "Yes, but make it Saturday.")).toEqual([]);
  });
});
