import { describe, it, expect } from "vitest";
import type { InteractionDecision } from "../interaction-policy.js";
import { PipelineBusImpl } from "../pipeline-bus.js";
import { RuleBasedInteractionPolicy, type RuleBasedInteractionPolicyDeps } from "./rule-based.js";
import { PrimarySpeakerGate } from "../primary-speaker-gate.js";
import { TtsPlayoutClock } from "../tts-playout-clock.js";
import { collectMetrics, settle } from "../test-helpers.js";

const INTERRUPT: InteractionDecision = { kind: "interrupt", interruptedContextId: "assistant-turn" };
const MM_HMM: InteractionDecision = { kind: "backchannel", cue: "mm_hmm" };

function createPolicy(backchannel?: RuleBasedInteractionPolicyDeps["backchannel"]) {
  const bus = new PipelineBusImpl();
  void bus.start();
  const ttsPlayout = new TtsPlayoutClock();
  const policy = new RuleBasedInteractionPolicy({
    bus,
    primarySpeakerGate: new PrimarySpeakerGate(),
    ttsPlayout,
    minInterruptionMs: 280,
    backchannel,
  });
  return {
    policy,
    ttsPlayout,
    metrics: collectMetrics(bus),
    startSpeech: (timestampMs: number, interruptedContextId = "assistant-turn") =>
      policy.observe({ kind: "vad_speech_started", contextId: "user", timestampMs, confidence: 0.99, interruptedContextId }),
    keepSpeaking: (timestampMs: number) =>
      policy.observe({ kind: "vad_speech_activity", contextId: "user", timestampMs }),
    endSpeech: (timestampMs: number, hasActiveTts: boolean) =>
      policy.observe({ kind: "vad_speech_ended", contextId: "user", timestampMs, hasActiveTts }),
    toolCall: (toolCallPhase: "started" | "delayed" | "complete", timestampMs: number, contextId = "turn-1") =>
      policy.observe({ kind: "delegate_state", contextId, timestampMs, toolCallPhase }),
  };
}

function createSpeakingPolicy() {
  const harness = createPolicy();
  harness.ttsPlayout.noteAudio("assistant-turn", 100, 1000);
  return harness;
}

describe("RuleBasedInteractionPolicy", () => {
  it("parity vector: sustained speech commits interrupt at activity frame", () => {
    const { startSpeech, keepSpeaking } = createSpeakingPolicy();

    expect(startSpeech(2000)).toEqual([]);
    expect(keepSpeaking(2300)).toEqual([INTERRUPT]);
  });

  it("suppresses short speech blip without interrupt decision", async () => {
    const { metrics, startSpeech, keepSpeaking, endSpeech } = createSpeakingPolicy();

    startSpeech(3000);
    keepSpeaking(3090);
    expect(endSpeech(3130, true)).toEqual([]);
    await settle();

    expect(metrics.map(([name]) => name)).toContain("interrupt.suppressed_short_speech");
  });

  it("suppresses backchannel interim without interrupt decision", async () => {
    const { policy, metrics, startSpeech, keepSpeaking } = createSpeakingPolicy();

    startSpeech(2000);
    policy.observe({ kind: "stt_partial", contextId: "user", timestampMs: 2050, text: "uh huh" });
    expect(keepSpeaking(2300)).toEqual([]);
    await settle();

    expect(metrics.map(([name]) => name)).toContain("interrupt.suppressed_backchannel");
  });

  it("reset clears pending state", () => {
    const { policy, startSpeech, keepSpeaking } = createSpeakingPolicy();

    startSpeech(4000);
    policy.reset("user");

    expect(keepSpeaking(4300)).toEqual([]);
  });

  it("IP-C3: emits no backchannel on VAD/user-pause observations", () => {
    const { keepSpeaking, endSpeech } = createPolicy();

    expect(endSpeech(5000, false)).toEqual([]);
    expect(keepSpeaking(5100)).toEqual([]);
  });

  it("IP-C3: emits exactly one cue on started → delayed and clears on complete", () => {
    const { toolCall } = createPolicy();

    toolCall("started", 1000);
    expect(toolCall("delayed", 3000)).toEqual([MM_HMM]);
    expect(toolCall("delayed", 3200)).toEqual([]);

    toolCall("complete", 4000);
    toolCall("started", 5000);
    expect(toolCall("delayed", 7000)).toEqual([MM_HMM]);
  });

  it("IP-C3: suppresses backchannel when TTS is active or the user is speaking", () => {
    const { ttsPlayout, startSpeech, toolCall } = createSpeakingPolicy();

    toolCall("started", 1000);
    expect(toolCall("delayed", 3000)).toEqual([]);

    ttsPlayout.release("assistant-turn");
    toolCall("started", 4000, "turn-2");
    startSpeech(4100, "");
    expect(toolCall("delayed", 6000, "turn-2")).toEqual([]);
  });

  it("IP-C3: reset clears delegate-gap backchannel state", () => {
    const { policy, toolCall } = createPolicy();

    toolCall("started", 1000);
    policy.reset("turn-1");

    expect(toolCall("delayed", 3000)).toEqual([]);
  });

  it.each([
    ["disabled returns empty decisions", { enabled: false }, []],
    ["cue-set knob selects first cue", { cues: ["uh_huh"] }, [{ kind: "backchannel", cue: "uh_huh" }]],
  ])("backchannel %s", (_name, backchannel, expected) => {
    const { toolCall } = createPolicy(backchannel);

    toolCall("started", 1000);

    expect(toolCall("delayed", 3000)).toEqual(expected);
  });
});
