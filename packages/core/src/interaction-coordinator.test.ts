import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { PipelineBusImpl } from "./pipeline-bus.js";
import { InteractionCoordinator } from "./interaction-coordinator.js";
import type { InteractionDecision } from "./interaction-policy.js";
import { TurnArbiter } from "./turn-arbiter.js";
import { PrimarySpeakerGate } from "./primary-speaker-gate.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { TimerScheduler } from "./scheduler.js";
import { collectPackets, pushPacket } from "./testing.js";
import { collectMetrics, settle } from "./test-helpers.js";

type CoordinatorDeps = ConstructorParameters<typeof InteractionCoordinator>[0];

const TAKE_TURN: InteractionDecision = { kind: "take_turn", confidence: 1 };
const BACKCHANNEL: InteractionDecision = { kind: "backchannel", cue: "mm_hmm" };

function createCoordinator(
  decide: InteractionDecision | InteractionDecision[],
  deps: Partial<CoordinatorDeps> = {},
) {
  const bus = new PipelineBusImpl();
  void bus.start();
  const coordinator = new InteractionCoordinator({
    bus,
    policy: {
      observe: () => {
        const decision = Array.isArray(decide) ? decide.shift() : decide;
        return decision ? [decision] : [];
      },
      reset: () => {},
    },
    executor: new TurnArbiter({
      bus,
      primarySpeakerGate: new PrimarySpeakerGate(),
      ttsPlayout: new TtsPlayoutClock(),
      minInterruptionMs: 280,
    }),
    scheduler: new TimerScheduler(),
    caps: {},
    ...deps,
  });
  coordinator.initialize();
  const finalizes = collectPackets(bus, "stt.finalize");
  return {
    bus,
    coordinator,
    metrics: collectMetrics(bus),
    finalizeRequests: () => finalizes.map((packet) => packet.contextId),
    completions: collectPackets(bus, "eos.turn_complete"),
    endSpeech: () =>
      coordinator.observe({ kind: "vad_speech_ended", contextId: "turn-1", timestampMs: 1000, soundMs: 0, hasActiveTts: false }),
    hearFinal: (text: string, timestampMs = 1100) =>
      pushPacket(bus, "stt.result", "turn-1", { text, confidence: 0.95, language: "en-US" }, timestampMs),
  };
}

describe("InteractionCoordinator", () => {
  it("emits interrupt.detected for the interrupted context on an interrupt decision", async () => {
    const { bus, coordinator } = createCoordinator({ kind: "interrupt", interruptedContextId: "assistant-turn" });
    const interrupts = collectPackets(bus, "interrupt.detected");

    coordinator.observe({ kind: "vad_speech_activity", contextId: "user", timestampMs: 1000, soundMs: 0 });
    await settle();

    expect(interrupts.map((packet) => packet.contextId)).toEqual(["assistant-turn"]);
  });

  it.each<[string, Partial<CoordinatorDeps>, string]>([
    ["is emitted when nothing suppresses it", {}, "backchannel.emitted"],
    ["is suppressed when caps.emitsBackchannel is true", { caps: { emitsBackchannel: true } }, "backchannel.suppressed_caps"],
    ["is suppressed when TTS is active", { isTtsActive: () => true }, "backchannel.suppressed_tts_active"],
    ["is suppressed when the user is speaking", { isUserSpeaking: () => true }, "backchannel.suppressed_user_speaking"],
    ["is suppressed when the cue asset is missing", { hasCueAsset: () => false }, "backchannel.suppressed_missing_asset"],
  ])("a backchannel decision %s", async (_name, deps, metric) => {
    const { bus, coordinator, metrics } = createCoordinator(BACKCHANNEL, deps);
    const packets = collectPackets(bus, "interaction.backchannel");

    coordinator.observe({ kind: "delegate_state", contextId: "turn-1", timestampMs: 2000, toolCallPhase: "delayed" });
    await settle();

    expect(metrics.map(([name]) => name)).toEqual(["backchannel.candidate", metric]);
    const emitted = metric === "backchannel.emitted";
    expect(packets).toEqual(emitted ? [expect.objectContaining({ contextId: "turn-1", cue: "mm_hmm" })] : []);
  });
});

describe("InteractionCoordinator take_turn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("maps take_turn to stt.finalize and an eos.turn_complete delayed by 150 ms", async () => {
    const { finalizeRequests, completions, endSpeech, hearFinal } = createCoordinator(TAKE_TURN);

    endSpeech();
    hearFinal("hello there");
    await vi.advanceTimersByTimeAsync(0);
    expect(finalizeRequests()).toEqual(["turn-1"]);
    await vi.advanceTimersByTimeAsync(149);
    expect(completions).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(completions).toEqual([expect.objectContaining({ contextId: "turn-1", text: "hello there" })]);
  });

  it("uses a transcript that arrived before take_turn and requests STT finalization only once", async () => {
    const { coordinator, finalizeRequests, completions, hearFinal } = createCoordinator(TAKE_TURN);

    hearFinal("already final", 900);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 2; i += 1) {
      coordinator.observe({ kind: "audio_frame", contextId: "turn-1", timestampMs: 1000, audio: new Int16Array(320) });
    }

    await vi.advanceTimersByTimeAsync(0);
    expect(finalizeRequests()).toEqual(["turn-1"]);
    await vi.advanceTimersByTimeAsync(150);
    expect(completions).toEqual([expect.objectContaining({ contextId: "turn-1", text: "already final" })]);
  });

  it("waits for words still in the STT flush, for at most two seconds", async () => {
    for (const answered of [true, false]) {
      const { bus, completions, endSpeech, hearFinal } = createCoordinator(TAKE_TURN);
      hearFinal("specializes in");
      await vi.advanceTimersByTimeAsync(0);
      endSpeech();
      pushPacket(bus, "stt.finalize_status", "turn-1", { status: "pending" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(completions).toEqual([]);
      if (answered) {
        hearFinal("anxiety management");
        pushPacket(bus, "stt.finalize_status", "turn-1", { status: "settled" });
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.advanceTimersByTimeAsync(1200);
      }
      expect(completions.map(({ text }) => text)).toEqual([
        answered ? "specializes in anxiety management" : "specializes in",
      ]);
    }
  });

  it("completes a committed take_turn from the latest interim when no final STT ever arrives", async () => {
    const { bus, finalizeRequests, completions, endSpeech } = createCoordinator(TAKE_TURN);

    endSpeech();
    pushPacket(bus, "stt.interim", "turn-1", { text: "i wanted to ask" }, 1100);
    await vi.advanceTimersByTimeAsync(0);
    expect(finalizeRequests()).toEqual(["turn-1"]);
    expect(completions).toEqual([]);

    await vi.advanceTimersByTimeAsync(150);
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ contextId: "turn-1", text: "i wanted to ask" });
    expect(completions[0]!.transcripts).toHaveLength(1);
  });

  it("does not complete a take_turn when neither a final nor an interim ever arrives", async () => {
    const { completions, endSpeech } = createCoordinator(TAKE_TURN);

    endSpeech();
    await vi.advanceTimersByTimeAsync(5000);

    expect(completions).toEqual([]);
  });

  it("revokes a pending take_turn on hold", async () => {
    const { coordinator, completions, endSpeech, hearFinal } = createCoordinator([
      { kind: "take_turn", confidence: 0.2 },
      { kind: "hold" },
    ]);

    endSpeech();
    hearFinal("wait");
    await vi.advanceTimersByTimeAsync(0);
    coordinator.observe({ kind: "vad_speech_activity", contextId: "turn-1", timestampMs: 1200, soundMs: 200 });

    await vi.advanceTimersByTimeAsync(5000);
    expect(completions).toEqual([]);
  });

  it("revokes a pending take_turn when speech resumes", async () => {
    const { bus, completions, endSpeech, hearFinal } = createCoordinator({ kind: "take_turn", confidence: 0.5 });

    endSpeech();
    hearFinal("partial");
    await vi.advanceTimersByTimeAsync(0);
    pushPacket(bus, "vad.speech_started", "turn-1", { confidence: 0.9 }, 1200);

    await vi.advanceTimersByTimeAsync(5000);
    expect(completions).toEqual([]);
  });

  it.each<[string, Partial<CoordinatorDeps>, string | undefined, string | undefined]>([
    ["the session owner and a natural-end reason", { endpointingOwner: "smart_turn" }, "smart_turn", "end_of_speech"],
    [
      "force_finalized when the STT watchdog already fired",
      { endpointingOwner: "provider_stt", wasForceFinalized: (contextId) => contextId === "turn-1" },
      "provider_stt",
      "force_finalized",
    ],
    ["no decision when no owner is configured (unknown stays unknown)", {}, undefined, undefined],
  ])("labels the completing eos with %s", async (_name, deps, owner, reason) => {
    const { completions, endSpeech, hearFinal } = createCoordinator(TAKE_TURN, deps);

    endSpeech();
    hearFinal("hi");
    await vi.advanceTimersByTimeAsync(200);

    expect(completions).toHaveLength(1);
    expect(completions[0]!.endpointingOwner).toBe(owner);
    expect(completions[0]!.endpointingReason).toBe(reason);
  });
});
