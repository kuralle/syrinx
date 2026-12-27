import { describe, expect, it, vi } from "vitest";
import { SmartTurnInteractionPolicy } from "./interaction-policy.js";

const TURN = "turn-1";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openPolicy(probabilities: number[], config?: Record<string, unknown>) {
  const predictor = {
    initialize: vi.fn(async () => {}),
    predict: async () => probabilities.shift() ?? 0,
    close: vi.fn(async () => {}),
  };
  const policy = new SmartTurnInteractionPolicy(predictor);
  await policy.initialize(config);
  return {
    policy,
    predictor,
    speechStarted: () =>
      policy.observe({ kind: "vad_speech_started", contextId: TURN, timestampMs: 1000, confidence: 0.95 }),
    pauseAfter: async (text: string) => {
      policy.observe({ kind: "stt_partial", contextId: TURN, timestampMs: 1400, text });
      policy.observe({ kind: "vad_speech_ended", contextId: TURN, timestampMs: 1500, hasActiveTts: false });
      await pause(0);
    },
    frame: () =>
      policy.observe({ kind: "audio_frame", contextId: TURN, timestampMs: 1520, audio: new Int16Array(320) }),
  };
}

describe("SmartTurnInteractionPolicy", () => {
  it.each([
    ["selects the Silero-boundary + Smart Turn + semantic fusion path", 1, { confidence: 1, waitMs: 150 }],
    ["uses high-confidence semantics to shortcut an uncertain acoustic result", 0.1, { confidence: 0.9, waitMs: 335 }],
  ])("%s", async (_name, probability, release) => {
    const t = await openPolicy([probability]);
    t.speechStarted();
    await t.pauseAfter("What are your office hours?");

    expect(t.frame()).toEqual([{ kind: "take_turn", ...release }]);
    await t.policy.close();
    expect(t.predictor.initialize).toHaveBeenCalled();
    expect(t.predictor.close).toHaveBeenCalled();
  });

  it("holds an acoustically-complete mid-thought pause, then releases at the safety fallback", async () => {
    const t = await openPolicy([1], { semantic_defer_fallback_ms: 1 });
    t.speechStarted();
    await t.pauseAfter("I need to know");
    expect(t.frame()).toEqual([{ kind: "hold" }]);

    await pause(5);
    expect(t.frame()).toEqual([{ kind: "take_turn", confidence: 0, waitMs: 0 }]);
    await t.policy.close();
  });

  it("takes its decision back when the last words show the caller stopped mid-sentence", async () => {
    const t = await openPolicy([1]);
    t.speechStarted();
    await t.pauseAfter("I'm calling about my order.");
    expect(t.frame()).toEqual([expect.objectContaining({ kind: "take_turn" })]);

    const text = "I'm calling about my order. I placed it last Tuesday, and";
    expect(t.policy.observe({ kind: "stt_final", contextId: TURN, timestampMs: 1800, text })).toEqual([{ kind: "hold" }]);
    await t.policy.close();
  });

  it("holds a complete endpoint below the configured voiced-duration minimum", async () => {
    const t = await openPolicy([1], { min_speech_ms: 20 });
    t.speechStarted();
    t.policy.observe({
      kind: "audio_frame",
      contextId: TURN,
      timestampMs: 1200,
      audio: new Int16Array(160),
      sampleRateHz: 16000,
    });
    await t.pauseAfter("What are your office hours?");

    expect(t.frame()).toEqual([{ kind: "hold" }]);
    await t.policy.close();
  });

  it("keeps synchronous audio-frame observation p99 within 5ms", async () => {
    const t = await openPolicy([], { max_audio_samples: 16000 });
    t.speechStarted();

    const durations: number[] = [];
    for (let index = 0; index < 1000; index += 1) {
      const startedAt = performance.now();
      t.frame();
      durations.push(performance.now() - startedAt);
    }
    durations.sort((left, right) => left - right);
    expect(durations[Math.floor(durations.length * 0.99) - 1]).toBeLessThanOrEqual(5);
    await t.policy.close();
  });
});
