import { readFile } from "node:fs/promises";
import { ErrorCategory, VoiceAgentSession } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import { FakeBridge, FakeSTT, FakeTTS, FakeVAD } from "@kuralle-syrinx/test";
import { describe, expect, it, vi } from "vitest";
import { expectCliError, useTempDir } from "./__fixtures__/test-helpers.js";
import { EXIT_CODES } from "./exit-codes.js";
import { driveTurn } from "./turn-runner.js";

const VAD_SCRIPT = [
  ...Array.from({ length: 48 }, () => 0.95),
  ...Array.from({ length: 12_000 }, () => 0.02),
];

function buildSession(userLine: string, reply: string, stt: FakeSTT, vad?: FakeVAD): VoiceAgentSession {
  const frame = { data: new Int16Array(320), sampleRateHz: 16000, durationMs: 20 };
  const session = new VoiceAgentSession({
    plugins: {
      ...(vad ? { vad: { scriptedSpeechProbabilities: VAD_SCRIPT } } : {}),
      stt: { scriptedEvents: [{ kind: "final", text: userLine, confidence: 0.99, ts: Date.now() }] },
      bridge: { scriptedEvents: [{ kind: "text", delta: reply }, { kind: "done" }] },
      tts: { scriptedAudioBatches: [{ frame, final: true }] },
    },
    sttForceFinalizeTimeoutMs: 0,
  });
  if (vad) session.registerPlugin("vad", vad);
  session.registerPlugin("stt", stt);
  session.registerPlugin("bridge", new FakeBridge());
  session.registerPlugin("tts", new FakeTTS());
  return session;
}

describe("driveTurn (contract, fakes)", () => {
  const temp = useTempDir();

  it("returns TurnResult-shaped output without live providers, given an already-built session", async () => {
    const userLine = "Hi, what's the weather like today?";
    const vad = new FakeVAD();
    const stt = new FakeSTT();
    const result = await driveTurn({
      session: buildSession(userLine, "It is seventy degrees.", stt, vad),
      inputWavPath: temp("unused.wav"),
      sessionDir: temp("session-a"),
      syntheticMono16kSamples: new Int16Array(320 * 80).fill(100),
      onAudioFrame: (contextId) => vad.processFrame(contextId),
      onAudioFed: (contextId) => stt.emitScripted(contextId),
    });

    expect(result.sessionDir).toBe(temp("session-a"));
    expect(result.finalTranscript).toBe(userLine);
    expect(result.agentReply.replace(/\s/g, "").length).toBeGreaterThan(0);
    expect(result.agentOutWavPath.endsWith("audio-out.wav")).toBe(true);
    expect(result.inputWavPath.endsWith("audio-in.wav")).toBe(true);
    expect(Number.isFinite(result.durationMs)).toBe(true);
    const transcript = JSON.parse(await readFile(result.transcriptJsonPath, "utf8")) as { finalTranscript: string };
    expect(transcript.finalTranscript).toBe(userLine);
  }, 25_000);

  it("drives a session given as a zero-arg factory (the --agent contract), not just a pre-built instance", async () => {
    const stt = new FakeSTT();
    const result = await driveTurn({
      session: () => buildSession("hi", "hello", stt),
      inputWavPath: temp("unused.wav"),
      sessionDir: temp("session-b"),
      syntheticMono16kSamples: new Int16Array(320 * 4),
      onAudioFed: (contextId) => stt.emitScripted(contextId),
    });
    expect(result.finalTranscript).toBe("hi");
  });

  it("finishes when a speech-to-speech model answers under a turn of its own", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const result = await driveTurn({
      session,
      inputWavPath: temp("unused.wav"),
      sessionDir: temp("session-e"),
      syntheticMono16kSamples: new Int16Array(320),
      onAudioFed: () => {
        pushPacket(session.bus, "tts.end", "greeting");
        pushPacket(session.bus, "turn.change", "model-turn", { previousContextId: "", reason: "realtime" });
        pushPacket(session.bus, "llm.delta", "model-turn", { text: "Paris." });
        pushPacket(session.bus, "tts.end", "model-turn");
      },
      ttsEndTimeoutMs: 1_000,
    });
    expect(result.agentReply).toBe("Paris.");
  });

  it("fails at once when a provider fails, instead of waiting for a reply that never comes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const session = buildSession("hi", "hello", new FakeSTT());
    const startedAtMs = Date.now();
    await expectCliError(
      () =>
        driveTurn({
          session,
          inputWavPath: temp("unused.wav"),
          sessionDir: temp("session-c"),
          syntheticMono16kSamples: new Int16Array(320),
          onAudioFed: (contextId) =>
            pushPacket(session.bus, "llm.error", contextId, {
              component: "llm",
              category: ErrorCategory.Authentication,
              cause: new Error("wrong api key"),
              isRecoverable: false,
            }),
        }),
      EXIT_CODES.BACKEND,
      "wrong api key",
    );
    expect(Date.now() - startedAtMs).toBeLessThan(5_000);
    expect(session.state).toBe("closed");
  });

  it("names a recording that does not exist, whatever it is called", async () => {
    await expectCliError(
      () => driveTurn({ session: buildSession("hi", "hello", new FakeSTT()), inputWavPath: temp("hello.wav"), sessionDir: temp("session-d") }),
      EXIT_CODES.USAGE,
      temp("hello.wav"),
    );
  });
});
