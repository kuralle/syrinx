import { describe, expect, it, vi } from "vitest";
import { TurnDetectorInteractionPolicy } from "./index.js";

const TURN = "turn-1";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openPolicy(probabilities: number[], config?: Record<string, unknown>) {
  let laterScore: number | null = null;
  const model = { hear: () => laterScore, score: () => probabilities.shift() ?? 0, close: vi.fn() };
  const policy = new TurnDetectorInteractionPolicy(() => model);
  await policy.initialize(config);
  return {
    policy,
    model,
    silenceScores: (score: number) => {
      laterScore = score;
    },
    speechStarted: () =>
      policy.observe({ kind: "vad_speech_started", contextId: TURN, timestampMs: 1000, confidence: 0.95 }),
    pauseAfter: (text: string) => {
      policy.observe({ kind: "stt_partial", contextId: TURN, timestampMs: 1400, text });
      return policy.observe({ kind: "vad_speech_ended", contextId: TURN, timestampMs: 1500, soundMs: 500, hasActiveTts: false });
    },
    frame: () =>
      policy.observe({ kind: "audio_frame", contextId: TURN, timestampMs: 1520, audio: new Int16Array(320) }),
  };
}

describe("TurnDetectorInteractionPolicy", () => {
  it("takes the turn when the model and the words agree the caller finished", async () => {
    const t = await openPolicy([1]);
    t.speechStarted();
    expect(t.pauseAfter("What are your office hours?")).toEqual([{ kind: "take_turn", confidence: 1, waitMs: 150 }]);
    await t.policy.close();
    expect(t.model.close).toHaveBeenCalled();
  });

  it("holds after a full stop until the silence convinces the model", async () => {
    const t = await openPolicy([0.1]);
    t.speechStarted();
    expect(t.pauseAfter("My name is Priya.")).toEqual([{ kind: "hold" }]);

    t.silenceScores(0.9);
    expect(t.frame()).toEqual([expect.objectContaining({ kind: "take_turn" })]);
    await t.policy.close();
  });

  it("holds an acoustically-complete mid-thought pause, then releases at the safety fallback", async () => {
    const t = await openPolicy([1], { semantic_defer_fallback_ms: 1 });
    t.speechStarted();
    expect(t.pauseAfter("I need to know")).toEqual([{ kind: "hold" }]);

    await pause(5);
    expect(t.frame()).toEqual([{ kind: "take_turn", confidence: 0, waitMs: 0 }]);
    await t.policy.close();
  });

  it("judges the words with the caller's own function", async () => {
    const model = { hear: () => null, score: () => 1, close: () => undefined };
    const policy = new TurnDetectorInteractionPolicy(() => model, (text) =>
      text.endsWith("සහ")
        ? { complete: false, label: "incomplete", confidence: 0.85 }
        : { complete: true, label: "complete", confidence: 0.55 });
    await policy.initialize();
    const pauseAfter = (contextId: string, text: string) => {
      policy.observe({ kind: "vad_speech_started", contextId, timestampMs: 1000, confidence: 0.95 });
      policy.observe({ kind: "stt_partial", contextId, timestampMs: 1400, text });
      return policy.observe({ kind: "vad_speech_ended", contextId, timestampMs: 1500, soundMs: 500, hasActiveTts: false });
    };
    expect(pauseAfter("a", "මගේ ගිණුමෙන් රුපියල් දහදාහක් සහ")).toEqual([{ kind: "hold" }]);
    expect(pauseAfter("b", "මගේ ශේෂය කීයද")).toEqual([expect.objectContaining({ kind: "take_turn" })]);
    await policy.close();
  });

  it("takes its decision back when the last words show the caller stopped mid-sentence", async () => {
    const t = await openPolicy([1]);
    t.speechStarted();
    expect(t.pauseAfter("I'm calling about my order.")).toEqual([expect.objectContaining({ kind: "take_turn" })]);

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
    expect(t.pauseAfter("What are your office hours?")).toEqual([{ kind: "hold" }]);
    await t.policy.close();
  });

  it("keeps synchronous audio-frame observation p99 within 5ms", async () => {
    const t = await openPolicy([]);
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
