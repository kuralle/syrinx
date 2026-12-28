import { fromStreamText } from "@kuralle-syrinx/aisdk";
import type { ReasoningPart } from "@kuralle-syrinx/core";
import { isStepCount, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { decideWith, failing, scriptedModel, silent } from "./__tests__/fixtures.js";
import { guardTools, type Guard, type GuardToolsOptions, type ToolLike } from "./index.js";

const NOT_REQUESTED: Guard = {
  name: "not_requested",
  instructions: "Does the call do something that the caller did not ask for?",
  message: "The caller did not ask for a refund.",
};

function shop() {
  const refunds: number[] = [];
  const tools = {
    refund: tool({
      description: "Refund an order.",
      inputSchema: z.object({ amount: z.number() }),
      execute: async ({ amount }) => {
        refunds.push(amount);
        return { refunded: amount };
      },
      toModelOutput: ({ output }) => ({ type: "text", value: `Refunded ${output.refunded.toFixed(2)} dollars.` }),
    }),
    hours: tool({ description: "Opening hours.", inputSchema: z.object({}), execute: async () => "Nine to five." }),
    sign: tool({ description: "Ask the caller to sign on screen.", inputSchema: z.object({}) }),
  };
  return { tools, refunds };
}

async function askForRefund(options: Omit<GuardToolsOptions, "guards">) {
  const { tools, refunds } = shop();
  const { model, prompts } = scriptedModel([{ tool: "refund", args: { amount: 500 } }, { text: "Done talking." }]);
  const reasoner = fromStreamText({
    model,
    tools: guardTools(tools, { ...options, guards: [NOT_REQUESTED], tools: ["refund"] }),
    stopWhen: isStepCount(3),
  });
  const parts: ReasoningPart[] = [];
  const signal = new AbortController().signal;
  const messages = [{ role: "assistant", content: "What can I do for you?" }] as const;
  for await (const part of reasoner.stream({ userText: "When does my order arrive?", messages, signal })) parts.push(part);
  return { parts, refunds, toldModel: prompts.at(-1) ?? "" };
}

describe("guardTools", () => {
  it("does not run a blocked tool, tells the model why, and lets it finish the turn", async () => {
    const { decide, asked } = decideWith({ not_requested: 0.9 });
    const { parts, refunds, toldModel } = await askForRefund({ decide });
    expect(refunds).toEqual([]);
    expect(toldModel).toContain("The action was not done. The caller did not ask for a refund.");
    expect(parts.at(-1)).toMatchObject({ type: "finish", text: "Done talking." });
    expect(JSON.parse(asked[0]?.input ?? "")).toEqual({
      tool: "refund",
      arguments: { amount: 500 },
      conversation: [
        { role: "assistant", text: "What can I do for you?" },
        { role: "user", text: "When does my order arrive?" },
      ],
    });
  });

  it("runs an allowed tool and keeps its own result for the model", async () => {
    const { refunds, toldModel } = await askForRefund({ decide: decideWith({ not_requested: 0.1 }).decide });
    expect(refunds).toEqual([500]);
    expect(toldModel).toContain("Refunded 500.00 dollars.");
  });

  it.each([
    ["fails", failing],
    ["takes too long", silent],
  ])("does not run the tool when the check %s, unless told to allow it", async (_what, decide) => {
    const blocked = await askForRefund({ decide, timeoutMs: 20 });
    expect(blocked.refunds).toEqual([]);
    expect(blocked.toldModel).toContain("The action was not done. The safety check before this action failed.");
    expect((await askForRefund({ decide, timeoutMs: 20, onFailure: "allow" })).refunds).toEqual([500]);
  });

  it("does not run the tool when the caller interrupts the check", async () => {
    const { tools, refunds } = shop();
    const { refund } = guardTools(tools, { decide: silent, guards: [NOT_REQUESTED], onFailure: "allow" });
    const caller = new AbortController();
    setTimeout(() => caller.abort(new Error("interrupted")), 10);
    const call = { toolCallId: "c1", messages: [], abortSignal: caller.signal, context: {} };
    await expect(refund.execute?.({ amount: 500 }, call)).rejects.toThrow("interrupted");
    expect(refunds).toEqual([]);
  });

  it("returns the final result of a tool that reports progress", async () => {
    const tools = {
      count: {
        execute: async function* () {
          yield "counting";
          yield "three";
        },
      },
    };
    const { count } = guardTools(tools, { decide: decideWith({ not_requested: 0 }).decide, guards: [NOT_REQUESTED] });
    expect(await count.execute()).toBe("three");
  });

  it("leaves tools alone that it was not asked to guard or that run elsewhere", async () => {
    const { decide, asked } = decideWith({ not_requested: 1 });
    const { tools } = shop();
    const some = guardTools(tools, { decide, guards: [NOT_REQUESTED], tools: ["refund"] });
    const all = guardTools(tools, { decide, guards: [NOT_REQUESTED] });
    expect(await some.hours.execute?.({}, { toolCallId: "c1", messages: [], context: {} })).toBe("Nine to five.");
    expect(all.sign).toEqual(tools.sign);
    expect(asked).toEqual([]);
  });

  it.each(["refnud", "sign"])("refuses to start when it cannot guard the named tool %s", (name) => {
    const tools: Record<string, ToolLike> = shop().tools;
    expect(() => guardTools(tools, { decide: silent, guards: [NOT_REQUESTED], tools: [name] })).toThrow(`Cannot guard "${name}"`);
  });
});
