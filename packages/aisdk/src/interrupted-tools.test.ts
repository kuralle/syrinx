import { simulateReadableStream, isStepCount, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { VoiceAgentSession, type Reasoner, type ReasonerMessage } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import { aborted, finish, openBridge, pause, textDelta, toolCall, waitFor } from "./__tests__/test-helpers.js";
import { fromStreamText, ReasoningBridge } from "./index.js";

type Say = { readonly text: string } | { readonly call: string; readonly with: object };
type Part = { type: string; toolName?: string; input?: unknown; output?: { value: string } };

const toolParts = (messages: readonly { content: unknown }[]): Part[] =>
  messages.flatMap(({ content }) => (Array.isArray(content) ? (content as Part[]) : [])).filter(({ type }) => type !== "text");

function shop(script: Say[], options: { refundMs?: number; readOnly?: boolean } = {}) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  };
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const step = script.shift()!;
      const id = crypto.randomUUID();
      const said =
        "text" in step
          ? [{ type: "text-start" as const, id }, { type: "text-delta" as const, id, delta: step.text }, { type: "text-end" as const, id }]
          : [{ type: "tool-call" as const, toolCallId: id, toolName: step.call, input: JSON.stringify(step.with) }];
      const unified = "text" in step ? ("stop" as const) : ("tool-calls" as const);
      return {
        stream: simulateReadableStream({ chunks: [...said, { type: "finish" as const, finishReason: { unified, raw: undefined }, usage }] }),
      };
    },
  });
  const refunds: Array<"started" | "done" | "aborted"> = [];
  const refund = tool({
    inputSchema: z.object({ order: z.number() }),
    execute: async (_input, { abortSignal }) => {
      refunds.push("started");
      await Promise.race([pause(options.refundMs ?? 60), aborted(abortSignal!)]);
      refunds.push(abortSignal!.aborted ? "aborted" : "done");
      return { refunded: 40 };
    },
  });
  const reasoner = fromStreamText({
    model,
    tools: { refund },
    stopWhen: isStepCount(4),
    ...(options.readOnly ? { interruptibleTools: ["refund"] } : {}),
  });
  return { reasoner, refunds, prompts: () => model.doStreamCalls.map(({ prompt }) => prompt) };
}

const REFUND = { call: "refund", with: { order: 7 } };

describe("a caller who interrupts a running tool", () => {
  it("gets an answer from its real result, and the tool does not run again", async () => {
    const { reasoner, refunds, prompts } = shop([REFUND, { text: "Yes, it is refunded." }]);
    const t = await openBridge(reasoner);
    t.complete("turn-1", "Refund order 7.");
    await t.seen("llm.tool_call", "turn-1");
    t.interrupt("turn-1");
    t.complete("turn-2", "Hello?");
    await t.seen("llm.done", "turn-2");
    await t.close();

    expect(refunds).toEqual(["started", "done"]);
    expect(prompts()).toHaveLength(2);
    const [call, result] = toolParts(prompts()[1]!);
    expect(call).toMatchObject({ type: "tool-call", toolName: "refund", input: { order: 7 } });
    expect(result).toMatchObject({ type: "tool-result", toolName: "refund", output: { value: '{"refunded":40}' } });
    expect(prompts()[1]!.at(-1)).toMatchObject({ role: "user", content: [{ text: "Hello?" }] });
  });

  it("stops a tool that is named as interruptible at once", async () => {
    const { reasoner, refunds } = shop([REFUND, { text: "Sorry, go on." }], { refundMs: 5_000, readOnly: true });
    const t = await openBridge(reasoner);
    t.complete("turn-1", "Refund order 7.");
    await waitFor(() => refunds.length === 1);
    t.interrupt("turn-1");
    t.complete("turn-2", "Hello?");
    await t.seen("llm.done", "turn-2");
    await t.close();

    expect(refunds).toEqual(["started", "aborted"]);
  });

  it("is told that the outcome is unknown when the tool does not end within timeout_ms", async () => {
    const requests: ModelMessage[][] = [];
    const t = await openBridge(
      async function* ({ messages }) {
        requests.push(messages);
        if (requests.length === 1) {
          yield toolCall("c1", "refund", { order: 7 });
          await new Promise(() => undefined);
        }
        yield textDelta("Let me check.");
        yield finish("stop");
      },
      {},
      { timeout_ms: 50 },
    );
    t.complete("turn-1", "Refund order 7.");
    await t.seen("llm.tool_call", "turn-1");
    t.interrupt("turn-1");
    t.complete("turn-2", "Hello?");
    await t.seen("llm.done", "turn-2");
    await t.close();

    expect(toolParts(requests[1]!)[1]!.output!.value).toContain("OUTCOME_UNKNOWN");
  });
});

describe("what later turns know about tools", () => {
  it("a reply that was heard to the end adds no tool messages", async () => {
    const { reasoner, prompts } = shop([REFUND, { text: "Done." }, { text: "Bye." }], { refundMs: 0 });
    const t = await openBridge(reasoner);
    for (const turn of ["turn-1", "turn-2"]) {
      t.complete(turn, "Refund order 7.");
      await t.seen("llm.done", turn);
      await pause(5);
    }
    await t.close();
    expect(toolParts(prompts()[2]!)).toEqual([]);
  });

  it("a retry after a failed model call knows what already ran", async () => {
    const requests: ModelMessage[][] = [];
    const t = await openBridge(
      async function* ({ messages }) {
        requests.push(messages);
        if (requests.length === 1) {
          yield toolCall("c1", "refund", { order: 7 });
          yield { type: "tool-result", toolCallId: "c1", toolName: "refund", input: {}, output: "refunded 40" } as never;
          throw new Error("429 rate limit");
        }
        yield textDelta("Refunded.");
        yield finish("stop");
      },
      {},
      { retry_max_attempts: 2, retry_base_delay_ms: 1 },
    );
    t.complete("turn-1", "Refund order 7.");
    await t.seen("llm.done", "turn-1");
    await t.close();
    expect(toolParts(requests[1]!)[1]!.output!.value).toBe("refunded 40");
  });

  it("in a session, a reply that was cut short leaves its tool results for the next turn", async () => {
    const seen: Array<readonly ReasonerMessage[]> = [];
    const first: Reasoner["stream"] = async function* () {
      yield { type: "tool-call", toolId: "c1", toolName: "refund", args: { order: 7 } };
      yield { type: "tool-result", toolId: "c1", toolName: "refund", result: "refunded 40" };
      yield { type: "text-delta", text: "I sent forty dollars back to your card." };
      yield { type: "finish", reason: "stop", text: "I sent forty dollars back to your card." };
    };
    const session = new VoiceAgentSession({ plugins: { bridge: {} } });
    session.registerPlugin("bridge", new ReasoningBridge({ stream: (turn) => (seen.push(turn.messages), first(turn)) }));
    await session.start();
    const say = async (contextId: string, text: string) => {
      pushPacket(session.bus, "stt.result", contextId, { text, confidence: 1 });
      pushPacket(session.bus, "eos.turn_complete", contextId, { text, transcripts: [] });
      await pause(20);
    };
    await say("turn-1", "Refund order 7.");
    pushPacket(session.bus, "tts.audio", "turn-1", { audio: new Uint8Array(96000), sampleRateHz: 16000 });
    await pause(5);
    pushPacket(session.bus, "interrupt.detected", "turn-1", { source: "vad" });
    await pause(10);
    await say("turn-2", "Hello?");
    await session.close();

    expect(seen.at(-1)!.slice(0, 3).map(({ role, content }) => `${role}:${content}`)).toEqual([
      "user:Refund order 7.",
      "assistant:",
      "tool:refunded 40",
    ]);
  });
});
