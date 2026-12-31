import { describe, it, expect } from "vitest";
import { PipelineBusImpl } from "./pipeline-bus.js";
import { TurnArbiter } from "./turn-arbiter.js";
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

function createArbiter(minInterruptionMs = 280) {
  const bus = new PipelineBusImpl();
  void bus.start();
  const gate = new PrimarySpeakerGate();
  const ttsPlayout = new TtsPlayoutClock();
  const arbiter = new TurnArbiter({
    bus,
    primarySpeakerGate: gate,
    ttsPlayout,
    minInterruptionMs,
  });
  ttsPlayout.noteAudio("assistant-turn", 100, 1000);
  const interrupts = collectPackets(bus, "interrupt.detected");
  let startedAtMs = 0;
  return {
    arbiter,
    gate,
    ttsPlayout,
    metrics: collectMetrics(bus),
    interrupted: () => interrupts.map((packet) => packet.contextId),
    enrollPrimary: () => {
      for (let i = 0; i < 12; i += 1) gate.enrollUserTurnChunk(PRIMARY);
      gate.lockProfileFromFirstTurn();
    },
    startSpeech: (timestampMs: number, contextId = "user") => {
      startedAtMs = timestampMs;
      arbiter.onSpeechStarted({ kind: "vad.speech_started", contextId, timestampMs, confidence: 0.99 }, "assistant-turn");
    },
    keepSpeaking: (timestampMs: number) =>
      arbiter.onSpeechActivity({ kind: "vad.speech_activity", contextId: "user", timestampMs }, timestampMs - startedAtMs),
    endSpeech: (timestampMs: number, hasActiveTts: boolean) =>
      arbiter.onSpeechEnded({ kind: "vad.speech_ended", contextId: "user", timestampMs }, timestampMs - startedAtMs, hasActiveTts),
    hear: (audio: Uint8Array, fromMs: number, frames = 1) => {
      for (let i = 0; i < frames; i += 1) {
        arbiter.observeBargeInAudio({ kind: "vad.audio", contextId: "user", timestampMs: fromMs + i * 30, audio });
      }
    },
  };
}

describe("TurnArbiter", () => {
  it("commits sustained speech when playout is active", async () => {
    const { metrics, interrupted, startSpeech, keepSpeaking } = createArbiter();

    startSpeech(2000);
    keepSpeaking(2300);
    await settle();

    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics).toEqual(committedAfter("300"));
  });

  it("does not commit when the words are barely recognised", async () => {
    const { arbiter, metrics, interrupted, startSpeech, keepSpeaking } = createArbiter();

    startSpeech(2000);
    arbiter.noteTranscriptConfidence(0.21);
    keepSpeaking(2300);
    await settle();

    expect(interrupted()).toEqual([]);
    expect(metrics).toEqual([["interrupt.suppressed_low_confidence", "300"]]);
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

describe("TurnArbiter provider STT evidence", () => {
  it("commits once evidence is sustained past minInterruptionMs", async () => {
    const { arbiter, metrics, interrupted } = createArbiter();

    arbiter.onProviderSttEvidence("user", 2000, "assistant-turn");
    await settle();
    expect(interrupted()).toEqual([]);

    arbiter.onProviderSttEvidence("user", 2300, "assistant-turn");
    await settle();
    expect(interrupted()).toEqual(["assistant-turn"]);
    expect(metrics).toEqual(committedAfter("300"));
  });

  it("does not commit while evidence is shorter than minInterruptionMs", async () => {
    const { arbiter, interrupted } = createArbiter();

    arbiter.onProviderSttEvidence("user", 2000, "assistant-turn");
    arbiter.onProviderSttEvidence("user", 2100, "assistant-turn");
    await settle();

    expect(interrupted()).toEqual([]);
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
    pushPacket(call.session.bus, "vad.speech_activity", "user-barge", {}, 2320);
    await settle(20);

    expect(call.interrupted()).toEqual(["assistant-turn"]);
    expect(call.metrics.map(([name]) => name)).not.toContain("interrupt.suppressed_non_primary");
    await call.session.close();
  });
});
