import { describe, it, expect } from "vitest";
import { PipelineBusImpl } from "./pipeline-bus.js";
import { TurnArbiter, isAcknowledgement } from "./turn-arbiter.js";
import { PrimarySpeakerGate } from "./primary-speaker-gate.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { VoiceAgentSession } from "./voice-agent-session.js";
import {
  BYSTANDER_SPEAKER_TONE_HZ,
  PRIMARY_SPEAKER_TONE_HZ,
  synthesizeTonePcm16,
} from "./primary-speaker-fixtures.js";
import { collectPackets, pushPacket } from "./testing.js";
import { collectMetrics, settle } from "./test-helpers.js";

const PRIMARY = synthesizeTonePcm16({ frequencyHz: PRIMARY_SPEAKER_TONE_HZ, durationMs: 32 });
const BYSTANDER = synthesizeTonePcm16({ frequencyHz: BYSTANDER_SPEAKER_TONE_HZ, durationMs: 32 });

const committedAfter = (ms: string) => [
  ["interrupt.committed_after_ms", ms],
  ["vaqi.interruption", "1"],
  ["interrupt.latency_ms", ms],
];

function createArbiter(minInterruptionMs = 280, pauseThenResolveBargeIn?: boolean) {
  const bus = new PipelineBusImpl();
  void bus.start();
  const gate = new PrimarySpeakerGate();
  const ttsPlayout = new TtsPlayoutClock();
  const arbiter = new TurnArbiter({
    bus,
    primarySpeakerGate: gate,
    ttsPlayout,
    minInterruptionMs,
    pauseThenResolveBargeIn,
  });
  ttsPlayout.noteAudio("assistant-turn", 100, 1000);
  const contextsOf = (kind: "interrupt.detected" | "interaction.duck" | "interaction.resume") => {
    const packets = collectPackets(bus, kind);
    return () => packets.map((packet) => packet.contextId);
  };
  return {
    arbiter,
    gate,
    ttsPlayout,
    metrics: collectMetrics(bus),
    interrupted: contextsOf("interrupt.detected"),
    ducked: contextsOf("interaction.duck"),
    resumed: contextsOf("interaction.resume"),
    enrollPrimary: () => {
      for (let i = 0; i < 12; i += 1) gate.enrollUserTurnChunk(PRIMARY);
      gate.lockProfileFromFirstTurn();
    },
    startSpeech: (timestampMs: number, contextId = "user") =>
      arbiter.onSpeechStarted({ kind: "vad.speech_started", contextId, timestampMs, confidence: 0.99 }, "assistant-turn"),
    keepSpeaking: (timestampMs: number) =>
      arbiter.onSpeechActivity({ kind: "vad.speech_activity", contextId: "user", timestampMs, isAsync: true }),
    endSpeech: (timestampMs: number, hasActiveTts: boolean) =>
      arbiter.onSpeechEnded({ kind: "vad.speech_ended", contextId: "user", timestampMs }, hasActiveTts),
    hear: (audio: Uint8Array, fromMs: number, frames = 1) => {
      for (let i = 0; i < frames; i += 1) {
        arbiter.observeBargeInAudio({ kind: "vad.audio", contextId: "user", timestampMs: fromMs + i * 30, audio });
      }
    },
  };
}

describe("TurnArbiter", () => {
  it.each<[string, { before?: string; during?: [string, number?] }]>([
    ["sustained speech when playout is active", {}],
    ["when a backchannel interim is stale, from before the barge-in window", { before: "uh huh" }],
    ["when the interim is not a backchannel (test:real_interrupt_not_suppressed)", { before: "wait stop" }],
    ["when the interim during the barge-in is not a backchannel", { during: ["wait stop"] }],
  ])("commits %s", async (_name, { before, during }) => {
    const { arbiter, metrics, interrupted, startSpeech, keepSpeaking } = createArbiter();

    if (before) arbiter.noteInterimEvidence(before);
    startSpeech(2000);
    if (during) arbiter.noteInterimEvidence(...during);
    keepSpeaking(2300);
    await settle();

    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics).toEqual(committedAfter("300"));
  });

  it.each<[string, [string, number?], string]>([
    ["backchannel interim (test:backchannel_suppressed)", ["uh huh"], "interrupt.suppressed_backchannel"],
    ["low-confidence speech evidence", ["I need help", 0.21], "interrupt.suppressed_low_confidence"],
  ])("suppresses %s at commit", async (_name, evidence, metric) => {
    const { arbiter, metrics, interrupted, startSpeech, keepSpeaking } = createArbiter();

    startSpeech(2000);
    arbiter.noteInterimEvidence(...evidence);
    keepSpeaking(2300);
    await settle();

    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual([[metric, "300"]]);
  });

  it("suppresses short speech on speech_ended", async () => {
    const { metrics, interrupted, startSpeech, endSpeech } = createArbiter();

    startSpeech(3000);
    endSpeech(3120, true);
    await settle();

    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual([["interrupt.suppressed_short_speech", "120"]]);
  });

  it("emits gate_resolved_after_tts_end when playout finished", async () => {
    const { ttsPlayout, metrics, interrupted, startSpeech, keepSpeaking } = createArbiter();

    ttsPlayout.scheduleRelease("assistant-turn", 1100);
    startSpeech(4000);
    keepSpeaking(4300);
    await settle();

    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual([["interrupt.gate_resolved_after_tts_end", "300"]]);
  });

  it("defers minInterruptionMs 0 cut until barge-in audio when profile exists", async () => {
    const { metrics, interrupted, enrollPrimary, startSpeech, hear } = createArbiter(0);
    enrollPrimary();

    startSpeech(6000);
    await settle();
    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual([]);

    hear(PRIMARY, 6005);
    await settle();
    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics).toEqual(committedAfter("5"));
  });

  it("suppresses non-primary sustained barge-in, then commits when primary speech continues", async () => {
    const { metrics, interrupted, enrollPrimary, startSpeech, keepSpeaking, hear } = createArbiter();
    enrollPrimary();

    startSpeech(9000);
    hear(BYSTANDER, 9020, 8);
    keepSpeaking(9320);
    await settle();
    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual([["interrupt.suppressed_non_primary", "320"]]);

    hear(PRIMARY, 9400, 6);
    keepSpeaking(9620);
    await settle();
    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics.slice(1)).toEqual(committedAfter("620"));
  });

  it("locks profile on idle speech end", () => {
    const { gate, endSpeech } = createArbiter();
    for (let i = 0; i < 8; i += 1) gate.enrollUserTurnChunk(PRIMARY);
    expect(gate.hasProfile()).toBe(false);

    endSpeech(9000, false);

    expect(gate.hasProfile()).toBe(true);
  });
});

describe("TurnArbiter pause-then-resolve barge-in (pauseThenResolveBargeIn)", () => {
  type Harness = ReturnType<typeof createArbiter>;
  const endEarly = ({ endSpeech }: Harness) => endSpeech(2120, true);
  const sustain = ({ keepSpeaking }: Harness) => keepSpeaking(2300);
  const backchannel = ({ arbiter, keepSpeaking }: Harness) => {
    arbiter.noteInterimEvidence("uh huh");
    keepSpeaking(2300);
  };

  it.each([
    ["resumes on short-speech suppression", endEarly, ["assistant-turn"]],
    ["resumes on backchannel suppression", backchannel, ["assistant-turn"]],
    ["emits NO resume when a real interrupt is committed", sustain, []],
  ])("ducks on speech start during active TTS and %s", async (_name, resolve, resumed) => {
    const harness = createArbiter(280, true);

    harness.startSpeech(2000);
    await settle();
    expect(harness.ducked()).toEqual(["assistant-turn"]);
    expect(harness.resumed()).toEqual([]);

    resolve(harness);
    await settle();
    expect(harness.resumed()).toEqual(resumed);
    expect(harness.ducked()).toHaveLength(1);
  });

  it("does NOT emit duck or resume when flag is off", async () => {
    const harness = createArbiter(280, false);

    harness.startSpeech(2000);
    backchannel(harness);
    await settle();

    expect(harness.ducked()).toEqual([]);
    expect(harness.resumed()).toEqual([]);
  });

  it("emits exactly one duck per pending window (no double-duck)", async () => {
    const { ducked, startSpeech } = createArbiter(280, true);

    startSpeech(2000);
    startSpeech(2100);
    await settle();

    expect(ducked()).toHaveLength(1);
  });
});

describe("isAcknowledgement", () => {
  it.each([
    ["Okay", ["okay", "sure"], true],
    ["  OK!  ", ["ok"], true],
    ["uh-huh", ["uh-huh", "uh huh"], true],
    ["uh huh", ["uh-huh", "uh huh"], true],
    ["nope", ["okay", "sure"], false],
    ["", ["ok"], false],
    ["   ", ["ok"], false],
  ])("matches %j against %j exactly after normalization: %s", (text, phrases, expected) => {
    expect(isAcknowledgement(text, phrases)).toBe(expected);
  });
});

describe("TurnArbiter provider STT evidence", () => {
  it("commits once evidence is sustained past minInterruptionMs", async () => {
    const { arbiter, metrics, interrupted } = createArbiter();

    arbiter.noteInterimEvidence("wait actually");
    arbiter.onProviderSttEvidence("user", 2000, "assistant-turn");
    await settle();
    expect(interrupted()).toEqual([]);

    arbiter.noteInterimEvidence("wait actually I need");
    arbiter.onProviderSttEvidence("user", 2300, "assistant-turn");
    await settle();
    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics).toEqual(committedAfter("300"));
  });

  it.each([
    ["does not commit while evidence is shorter than minInterruptionMs", "hm wait", 2100, []],
    ["suppresses backchannel evidence", "okay", 2300, [["interrupt.suppressed_backchannel", "300"]]],
  ])("%s", async (_name, text, secondAtMs, expectedMetrics) => {
    const { arbiter, metrics, interrupted } = createArbiter();

    arbiter.onProviderSttEvidence("user", 2000, "assistant-turn");
    arbiter.noteInterimEvidence(text);
    arbiter.onProviderSttEvidence("user", secondAtMs, "assistant-turn");
    await settle();

    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual(expectedMetrics);
  });

  it("cancels the deferred provider commit when the arbiter is cleared", async () => {
    const { arbiter, interrupted } = createArbiter(20);

    arbiter.onProviderSttEvidence("user", 2000, "assistant-turn");
    arbiter.clear();
    await settle(60);

    expect(interrupted()).toEqual([]);
  });

  it("does not commit a second time from the timer after later evidence already committed", async () => {
    const { arbiter, interrupted } = createArbiter(20);

    arbiter.onProviderSttEvidence("user", 2000, "assistant-turn");
    arbiter.onProviderSttEvidence("user", 2050, "assistant-turn");
    await settle(60);

    expect(interrupted()).toHaveLength(1);
  });

  it("ignores evidence for a different user context while a barge-in is pending", async () => {
    const { arbiter, interrupted, startSpeech } = createArbiter();

    startSpeech(2000, "user-a");
    arbiter.noteInterimEvidence("something from another stream");
    arbiter.onProviderSttEvidence("user-b", 2400, "assistant-turn");
    await settle();
    expect(interrupted()).toEqual([]);

    arbiter.onProviderSttEvidence("user-a", 2400, "assistant-turn");
    await settle();
    expect(interrupted()).toEqual(["assistant-turn"]);
  });
});

describe("barge-in through VoiceAgentSession", () => {
  async function startSession(minInterruptionMs: number) {
    const session = new VoiceAgentSession({ plugins: {}, minInterruptionMs });
    const metrics = collectMetrics(session.bus);
    await session.start();
    const interrupts = collectPackets(session.bus, "interrupt.tts");
    return {
      session,
      metrics,
      interrupted: () => interrupts.map((packet) => packet.contextId),
      uplink: (audio: Uint8Array, fromMs: number, frames: number, stepMs = 20) => {
        for (let i = 0; i < frames; i += 1) {
          pushPacket(session.bus, "user.audio_received", "user-enroll", { audio }, fromMs + i * stepMs);
        }
      },
      startSpeech: async (contextId: string, timestampMs: number) => {
        pushPacket(session.bus, "vad.speech_started", contextId, { confidence: 0.99 }, timestampMs);
        await settle(20);
      },
      endEnrollment: async (timestampMs: number) => {
        pushPacket(session.bus, "vad.speech_ended", "user-enroll", {}, timestampMs);
        await settle(10);
      },
      startAssistantAudio: async () => {
        const audio = new Uint8Array([1, 2, 3, 4]);
        pushPacket(session.bus, "tts.audio", "assistant-turn", { audio, sampleRateHz: 16000 });
        await settle(10);
      },
    };
  }

  it("cuts immediately when minInterruptionMs is 0 and no speaker profile", async () => {
    const { session, metrics, interrupted, startSpeech, startAssistantAudio } = await startSession(0);
    await startAssistantAudio();

    await startSpeech("user", 4000);

    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics).toEqual([
      ["vaqi.interruption", "1"],
      ["interrupt.onset_to_logic_cancel_ms", expect.stringMatching(/^\d+$/)],
    ]);
    await session.close();
  });

  it("defers immediate cut until vad.audio when speaker profile is enrolled", async () => {
    const call = await startSession(0);
    await call.startSpeech("user-enroll", 1000);
    call.uplink(PRIMARY, 1000, 12);
    await call.endEnrollment(1300);
    await call.startAssistantAudio();

    await call.startSpeech("user-barge", 6000);
    expect(call.interrupted()).toEqual([]);
    expect(call.metrics.map(([name]) => name)).not.toContain("vaqi.interruption");

    pushPacket(call.session.bus, "vad.audio", "user-barge", { audio: PRIMARY }, 6005);
    await settle(20);
    expect(call.interrupted()).toEqual(["assistant-turn"]);
    expect(call.metrics.map(([name]) => name)).toContain("vaqi.interruption");
    await call.session.close();
  });

  it("ignores uplink audio before vad.speech_started when enrolling the primary speaker", async () => {
    const call = await startSession(280);
    call.uplink(BYSTANDER, 500, 20, 10);
    await settle(20);
    await call.startSpeech("user-enroll", 1000);
    call.uplink(PRIMARY, 1020, 12);
    await call.endEnrollment(1300);
    await call.startAssistantAudio();

    await call.startSpeech("user-barge", 2000);
    for (let i = 0; i < 8; i += 1) {
      pushPacket(call.session.bus, "vad.audio", "user-barge", { audio: PRIMARY }, 2020 + i * 30);
    }
    pushPacket(call.session.bus, "vad.speech_activity", "user-barge", { isAsync: true }, 2320);
    await settle(20);

    expect(call.interrupted()).toEqual(["assistant-turn"]);
    expect(call.metrics.map(([name]) => name)).not.toContain("interrupt.suppressed_non_primary");
    await call.session.close();
  });
});
