import { describe, expect, it, vi } from "vitest";
import { Agent } from "@mastra/core/agent";
import type { ReasonerTurn, ReasoningPart } from "@kuralle-syrinx/core";
import { fromMastraAgent, type MastraChunk } from "./from-mastra.js";

const textDelta = (text: string): MastraChunk => ({ type: "text-delta", payload: { text } });
const finish = (reason: string): MastraChunk => ({ type: "finish", payload: { stepResult: { reason } } });

const baseTurn = (): ReasonerTurn => ({
  userText: "Hi",
  messages: [{ role: "system", content: "test" }],
  signal: new AbortController().signal,
});

function streamOf(chunks: MastraChunk[], gate?: Promise<void>): ReadableStream<MastraChunk> {
  return new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      await gate;
      controller.close();
    },
  });
}

function fakeAgent(chunks: MastraChunk[], gate?: Promise<void>) {
  return {
    stream: vi.fn(async () => ({ runId: "run-1", fullStream: streamOf(chunks, gate) })),
    resumeStream: vi.fn(async (_data: unknown, _options: unknown) => ({
      runId: "run-1",
      fullStream: streamOf(chunks, gate),
    })),
  };
}

async function collect(agent: ReturnType<typeof fakeAgent>, turn: Partial<ReasonerTurn> = {}): Promise<ReasoningPart[]> {
  const parts: ReasoningPart[] = [];
  for await (const part of fromMastraAgent(agent).stream({ ...baseTurn(), ...turn })) parts.push(part);
  return parts;
}

describe("fromMastraAgent", () => {
  it("accepts a real Mastra Agent without a cast", () => {
    const agent = new Agent({ id: "support", name: "support", instructions: "Help.", model: "openai/gpt-4.1-mini" });
    expect(fromMastraAgent(agent)).toHaveProperty("stream");
  });

  it.each<[string, MastraChunk[], ReasoningPart[]]>([
    [
      "maps happy path: deltas, tool-call, tool-result, finish:stop",
      [
        textDelta("Hello "),
        textDelta("world."),
        { type: "tool-call", payload: { toolCallId: "tc-1", toolName: "get_weather", args: { city: "NYC" } } },
        { type: "tool-result", payload: { toolCallId: "tc-1", toolName: "get_weather", result: { temp: 72 } } },
        finish("stop"),
      ],
      [
        { type: "text-delta", text: "Hello " },
        { type: "text-delta", text: "world." },
        { type: "tool-call", toolId: "tc-1", toolName: "get_weather", args: { city: "NYC" } },
        { type: "tool-result", toolId: "tc-1", toolName: "get_weather", result: JSON.stringify({ temp: 72 }) },
        { type: "finish", reason: "stop", text: "Hello world." },
      ],
    ],
    [
      "maps finish(length) to finish with accumulated text",
      [textDelta("truncated"), finish("length")],
      [
        { type: "text-delta", text: "truncated" },
        { type: "finish", reason: "length", text: "truncated" },
      ],
    ],
    [
      "drops reasoning-delta and workflow chunks",
      [
        { type: "reasoning-delta", payload: { text: "thinking..." } },
        { type: "workflow-step", payload: { step: 1 } },
        textDelta("answer"),
        finish("stop"),
      ],
      [
        { type: "text-delta", text: "answer" },
        { type: "finish", reason: "stop", text: "answer" },
      ],
    ],
    [
      "maps tool-call-suspended to terminal suspended part",
      [{ type: "tool-call-suspended", payload: { suspendPayload: { message: "Approve the refund?" } } }],
      [
        {
          type: "suspended",
          runId: "run-1",
          prompt: "Approve the refund?",
          payload: { message: "Approve the refund?" },
        },
      ],
    ],
  ])("%s", async (_name, chunks, expected) => {
    expect(await collect(fakeAgent(chunks))).toEqual(expected);
  });

  it.each<[string, MastraChunk[], ReasoningPart[], string]>([
    [
      "error chunk",
      [textDelta("partial"), { type: "error", payload: { error: new Error("provider failed") } }],
      [{ type: "text-delta", text: "partial" }],
      "provider failed",
    ],
    [
      "abnormal finish (content-filter)",
      [finish("content-filter")],
      [],
      "Mastra provider did not complete normally: content-filter",
    ],
  ])("maps %s to terminal error", async (_name, chunks, before, message) => {
    const parts = await collect(fakeAgent(chunks));
    expect(parts.slice(0, -1)).toEqual(before);
    expect(parts.at(-1)).toMatchObject({ type: "error", recoverable: false, cause: { message } });
  });

  it("yields first text-delta before source stream completes (no buffering)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reasoner = fromMastraAgent(fakeAgent([textDelta("immediate")], gate));
    const first = await reasoner.stream(baseTurn())[Symbol.asyncIterator]().next();

    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text-delta", text: "immediate" });
    release();
  });

  it("returns without yielding when turn.signal is already aborted (barge-in)", async () => {
    const agent = fakeAgent([textDelta("should not appear"), finish("stop")]);
    expect(await collect(agent, { signal: AbortSignal.abort() })).toEqual([]);
  });

  it("resume turn calls resumeStream instead of stream", async () => {
    const agent = fakeAgent([textDelta("Done."), finish("stop")]);
    const { signal } = baseTurn();
    const parts = await collect(agent, { signal, resume: { runId: "run-1", data: { approved: true } } });

    expect(agent.stream).not.toHaveBeenCalled();
    expect(agent.resumeStream.mock.calls).toEqual([[{ approved: true }, { runId: "run-1", abortSignal: signal }]]);
    expect(parts).toEqual([
      { type: "text-delta", text: "Done." },
      { type: "finish", reason: "stop", text: "Done." },
    ]);
  });
});
