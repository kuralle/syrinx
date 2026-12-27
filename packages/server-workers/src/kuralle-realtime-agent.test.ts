import type { VectorizeIndex } from "@cloudflare/workers-types";
import type { ReasoningPart } from "@kuralle-syrinx/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRealtimeKuralleReasoner, type KuralleRealtimeEnv } from "./kuralle-realtime-agent.js";

const env: KuralleRealtimeEnv = {
  OPENAI_API_KEY: "test",
  VECTORIZE: { query: async () => ({ matches: [], count: 0 }) } as unknown as VectorizeIndex,
};

function answerModelRequestsWith(respond: () => Response): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/embeddings")) return respond();
    return Response.json({
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: new Array<number>(1536).fill(0.01) }],
      model: "text-embedding-3-small",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  });
}

function streamedReply(text: string): Response {
  const events = [
    { type: "response.created", response: { id: "r1", created_at: 0, model: "gpt-4.1-mini" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1" } },
    { type: "response.output_text.delta", item_id: "m1", delta: text },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m1" } },
    { type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 3 } } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function ask(sessionId: string): Promise<ReasoningPart[]> {
  const reasoner = await createRealtimeKuralleReasoner(env, { sessionId });
  const parts: ReasoningPart[] = [];
  const signal = new AbortController().signal;
  for await (const part of reasoner.stream({ userText: "When is the deadline?", messages: [], signal })) parts.push(part);
  return parts;
}

afterEach(() => vi.unstubAllGlobals());

describe("createRealtimeKuralleReasoner", () => {
  it.each([
    [402, "insufficient_quota", false],
    [429, "credit_balance_exhausted", true],
  ])("ends the turn with an error when OpenAI answers %i", async (status, code, recoverable) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    answerModelRequestsWith(() =>
      Response.json({ error: { message: `${code}: no credit`, type: code, code } }, { status, headers: { "retry-after-ms": "1" } }),
    );
    const parts = await ask(`refused-${String(status)}`);
    expect(parts.at(-1)).toMatchObject({ type: "error", recoverable });
    expect((parts.at(-1) as { cause: Error }).cause.message).toContain(code);
    expect(parts.filter((part) => part.type === "finish")).toEqual([]);
  });

  it("answers from the lookup it prepared while the caller was still speaking", async () => {
    let searches = 0;
    const query = async () => {
      searches += 1;
      return { matches: [], count: 0 };
    };
    const university = { ...env, VECTORIZE: { query } as unknown as VectorizeIndex };
    vi.resetModules();
    const { createRealtimeKuralleReasoner: create } = await import("./kuralle-realtime-agent.js");
    answerModelRequestsWith(() => streamedReply("The deadline is March 31."));
    const reasoner = await create(university, { sessionId: "prepared" });

    await reasoner.prepare?.("When is the deadline?");
    expect(searches).toBe(1);
    const signal = new AbortController().signal;
    const parts: ReasoningPart[] = [];
    for await (const part of reasoner.stream({ userText: "When is the deadline?", messages: [], signal })) parts.push(part);

    expect(parts.at(-1)).toEqual({
      type: "finish",
      reason: "stop",
      text: "The deadline is March 31.",
      usage: expect.objectContaining({ inputTokens: 5, outputTokens: 3 }),
    });
    expect(searches).toBe(1);
  });

  it("speaks the model's reply and reports how long retrieval took", async () => {
    answerModelRequestsWith(() => streamedReply("The deadline is March 31."));
    const parts = await ask("answered");
    expect(parts).toContainEqual({ type: "stage-timing", stage: "retrieval", durationMs: expect.any(Number) });
    expect(parts.at(-1)).toEqual({
      type: "finish",
      reason: "stop",
      text: "The deadline is March 31.",
      usage: expect.objectContaining({ inputTokens: 5, outputTokens: 3 }),
    });
  });
});
