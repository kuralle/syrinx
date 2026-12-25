import { describe, expect, it, vi } from "vitest";
import { WorkersAiSmartTurnPredictor } from "./workers-ai-smart-turn.js";

async function predictorFor(result: { is_complete?: boolean; probability?: number }) {
  const run = vi.fn(async (_model: string, _input: unknown) => result);
  const predictor = new WorkersAiSmartTurnPredictor({ run });
  await predictor.initialize({});
  return { predictor, run };
}

describe("WorkersAiSmartTurnPredictor", () => {
  it("calls ai.run with the v2 model, float32 dtype, and base64 audio", async () => {
    const { predictor, run } = await predictorFor({ is_complete: true, probability: 0.9 });
    const audio = new Float32Array([0.1, -0.2, 0.3]);
    expect(await predictor.predict(audio)).toBe(0.9);

    expect(run).toHaveBeenCalledTimes(1);
    const [model, input] = run.mock.calls[0]! as [string, { dtype: string; audio: string }];
    expect(model).toBe("@cf/pipecat-ai/smart-turn-v2");
    expect(input.dtype).toBe("float32");
    const decoded = Uint8Array.from(atob(input.audio), (char) => char.charCodeAt(0));
    expect(new Float32Array(decoded.buffer)).toEqual(audio);
  });

  it.each([
    ["missing", { is_complete: true }],
    ["undefined", { is_complete: false, probability: undefined }],
  ])("returns 0 when probability is %s", async (_name, result) => {
    const { predictor } = await predictorFor(result);
    expect(await predictor.predict(new Float32Array([0.5]))).toBe(0);
  });

  it("close is a no-op", async () => {
    const { predictor } = await predictorFor({ probability: 0.5 });
    await expect(predictor.close()).resolves.toBeUndefined();
  });
});
