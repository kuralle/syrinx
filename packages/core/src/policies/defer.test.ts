import { describe, it, expect } from "vitest";
import type { InteractionObservation } from "../interaction-policy.js";
import { DeferInteractionPolicy } from "./defer.js";

const user = { contextId: "user", timestampMs: 1000 };
const interruptedContextId = "assistant-turn";

const OBSERVATIONS: InteractionObservation[] = [
  { kind: "vad_speech_started", ...user, confidence: 0.99, interruptedContextId },
  { kind: "vad_speech_activity", ...user, soundMs: 300 },
  { kind: "vad_speech_ended", ...user, soundMs: 300, hasActiveTts: true },
  { kind: "vad_barge_in_audio", ...user, audio: new Uint8Array([1, 2, 3]) },
  { kind: "stt_partial", ...user, text: "hello", confidence: 0.9, interruptedContextId },
  { kind: "stt_final", ...user, text: "hello there", confidence: 0.95, interruptedContextId },
  { kind: "audio_frame", ...user, audio: new Int16Array([1, 2, 3]) },
  { kind: "playout_tick", contextId: interruptedContextId, timestampMs: 1800, playedOutMs: 500, ttsActive: true },
  { kind: "delegate_state", contextId: "turn-1", timestampMs: 1900, delegateInFlight: true },
];

describe("DeferInteractionPolicy", () => {
  it("observe returns [] for every observation kind", () => {
    const policy = new DeferInteractionPolicy();
    for (const obs of OBSERVATIONS) expect(policy.observe(obs), obs.kind).toEqual([]);
  });
});
