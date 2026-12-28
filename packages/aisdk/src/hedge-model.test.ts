import { streamText } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";
import { hedgeModel } from "./hedge-model.js";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type Behaviour = { readonly afterMs: number; readonly says: string } | { readonly afterMs: number; readonly fails: string };

function modelThat(...behaviours: Behaviour[]) {
  const signals: Array<AbortSignal | undefined> = [];
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      const behaviour = behaviours[signals.length]!;
      signals.push(abortSignal);
      await new Promise<void>((resolve, reject) => {
        setTimeout(resolve, behaviour.afterMs);
        abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
      });
      if ("fails" in behaviour) throw new Error(behaviour.fails);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: behaviour.says },
            { type: "text-end", id: "1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
          ],
        }),
      };
    },
  });
  return { model, signals };
}

async function reply(model: ReturnType<typeof hedgeModel>, abortSignal?: AbortSignal): Promise<string> {
  let failure: unknown;
  const { textStream } = streamText({ model, prompt: "What can I book?", maxRetries: 0, abortSignal, onError: ({ error }) => void (failure = error) });
  let text = "";
  for await (const delta of textStream) text += delta;
  if (failure) throw failure;
  return text;
}

describe("hedgeModel", () => {
  it("asks once when the model answers in time", async () => {
    const { model, signals } = modelThat({ afterMs: 5, says: "A cleaning." });

    expect(await reply(hedgeModel(model, { afterMs: 100 }))).toBe("A cleaning.");
    expect(signals).toHaveLength(1);
  });

  it("asks again when the model is late, uses the first answer and stops the other request", async () => {
    const { model, signals } = modelThat({ afterMs: 5_000, says: "Too late." }, { afterMs: 5, says: "A cleaning." });
    const startedAt = Date.now();

    expect(await reply(hedgeModel(model, { afterMs: 30 }))).toBe("A cleaning.");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
  });

  it("keeps the first request when it answers before the second", async () => {
    const { model, signals } = modelThat({ afterMs: 60, says: "A cleaning." }, { afterMs: 5_000, says: "Too late." });

    expect(await reply(hedgeModel(model, { afterMs: 30 }))).toBe("A cleaning.");
    expect(signals.map((signal) => signal?.aborted)).toEqual([false, true]);
  });

  it("still answers when one of the two requests fails", async () => {
    const { model } = modelThat({ afterMs: 60, fails: "no capacity" }, { afterMs: 80, says: "A cleaning." });

    expect(await reply(hedgeModel(model, { afterMs: 30 }))).toBe("A cleaning.");
  });

  it("reports a failure at once and does not ask again", async () => {
    const { model, signals } = modelThat({ afterMs: 5, fails: "bad request" });

    await expect(reply(hedgeModel(model, { afterMs: 30 }))).rejects.toThrow("bad request");
    expect(signals).toHaveLength(1);
  });

  it("stops both requests when the caller interrupts", async () => {
    const { model, signals } = modelThat({ afterMs: 5_000, says: "Too late." }, { afterMs: 5_000, says: "Too late." });
    const turn = new AbortController();
    const answer = reply(hedgeModel(model, { afterMs: 20 }), turn.signal).catch(() => "");
    setTimeout(() => turn.abort(), 60);
    await answer;

    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
  });
});
