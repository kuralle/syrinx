import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceAgentSession, type VoiceAgentSessionConfig } from "./voice-agent-session.js";
import type { AudioProcessor, InteractionObservation, InteractionPolicy } from "./index.js";
import { collectPackets, pushPacket } from "./testing.js";

const PCM = new Uint8Array([0x34, 0x12, 0xcc, 0xff]);

let session: VoiceAgentSession;

afterEach(() => session.close());

function createSession(
  config: Pick<VoiceAgentSessionConfig, "inboundProcessors" | "outboundProcessors" | "interactionPolicy"> = {},
): void {
  session = new VoiceAgentSession({
    plugins: {},
    ...config,
    ttsStallMs: 0,
    vaqiMissedResponseMs: 0,
    inputCadenceTimeoutMs: 0,
  });
}

type AudioObservation = Extract<InteractionObservation, { kind: "audio_frame" | "playout_tick" }>;

function audioPolicy(onAudio: (obs: AudioObservation) => void, observesAudioFrames?: true): InteractionPolicy {
  return {
    ...(observesAudioFrames ? { observesAudioFrames } : {}),
    observe(obs) {
      if (obs.kind === "audio_frame" || obs.kind === "playout_tick") onAudio(obs);
      return [];
    },
    reset() {},
  };
}

type AudioKind = "user.audio_received" | "vad.audio" | "stt.audio" | "tts.audio" | "record.user_audio";

function collectSubscriberSamples(...kinds: AudioKind[]): Array<[string, number]> {
  const heard: Array<[string, number]> = [];
  for (const kind of kinds) {
    session.bus.on(kind, (pkt) => {
      heard.push([kind, pkt.audio[0]!]);
    });
  }
  return heard;
}

function pushDuplexFrame(userAudio: Uint8Array = PCM, assistantAudio: Uint8Array = PCM): void {
  pushPacket(session.bus, "user.audio_received", "turn-1", { audio: userAudio, sampleRateHz: 16_000 }, 1000);
  pushPacket(session.bus, "tts.audio", "turn-1", { audio: assistantAudio, sampleRateHz: 24_000 }, 1020);
}

describe("VoiceAgentSession media plane", () => {
  it("gives an injected policy the caller's audio and the assistant's audio", async () => {
    const seen: Array<{ kind: string; samples: number[]; sampleRateHz: number | undefined }> = [];
    const interactionPolicy = audioPolicy((obs) => {
      seen.push({ kind: obs.kind, samples: [...(obs.audio ?? [])], sampleRateHz: obs.sampleRateHz });
    }, true);
    createSession({ interactionPolicy });
    await session.start();

    pushDuplexFrame();

    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { kind: "audio_frame", samples: [4660, -52], sampleRateHz: 16_000 },
      { kind: "playout_tick", samples: [4660, -52], sampleRateHz: 24_000 },
    ]);
  });

  it("does not let a policy that changes its audio change what speech-to-text receives", async () => {
    createSession({ interactionPolicy: audioPolicy((obs) => obs.audio?.fill(0), true) });
    const toStt = collectPackets(session.bus, "stt.audio");
    await session.start();
    const userAudio = PCM.slice();
    const assistantAudio = PCM.slice();

    pushDuplexFrame(userAudio, assistantAudio);

    await vi.waitFor(() => expect(toStt).toHaveLength(1));
    expect([...toStt[0]!.audio]).toEqual([0x34, 0x12, 0xcc, 0xff]);
    expect([...userAudio]).toEqual([0x34, 0x12, 0xcc, 0xff]);
    expect([...assistantAudio]).toEqual([0x34, 0x12, 0xcc, 0xff]);
  });

  it("sends recording audio to a listener that subscribes after the session started", async () => {
    createSession();
    const processed = collectPackets(session.bus, "tts.audio");
    await session.start();
    pushDuplexFrame();
    await vi.waitFor(() => expect(processed).toHaveLength(1));

    const user = collectPackets(session.bus, "record.user_audio");
    const assistant = collectPackets(session.bus, "record.assistant_audio");
    const later = new Uint8Array([1, 0, 2, 0]);
    pushDuplexFrame(later, later);

    await vi.waitFor(() => {
      expect(user).toHaveLength(1);
      expect(assistant).toHaveLength(1);
    });
    expect([...user[0]!.audio]).toEqual([1, 0, 2, 0]);
    expect([...assistant[0]!.audio]).toEqual([1, 0, 2, 0]);
  });

  it("sends recording audio to a reader of bus.allPackets when no handler is registered", async () => {
    createSession();
    const kinds: string[] = [];
    const reader = session.bus.allPackets.getReader();
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        kinds.push(value.packet.kind);
      }
    })();
    await session.start();

    pushDuplexFrame();

    await vi.waitFor(() => {
      expect(kinds).toContain("record.user_audio");
      expect(kinds).toContain("record.assistant_audio");
    });
  });

  it("reports assistant audio with an odd byte count as a pipeline error", async () => {
    createSession();
    const errors = collectPackets(session.bus, "pipeline.error");
    await session.start();

    pushDuplexFrame(PCM, new Uint8Array(5));

    await vi.waitFor(() => expect(errors).toHaveLength(1));
  });

  it("gives a policy that does not observe audio no audio frames and no assistant samples", async () => {
    const seen: InteractionObservation[] = [];
    createSession({ interactionPolicy: audioPolicy((obs) => seen.push(obs)) });
    await session.start();

    pushDuplexFrame();

    expect(seen).toEqual([{ kind: "playout_tick", contextId: "turn-1", timestampMs: 1020, ttsActive: true }]);
  });

  it("runs configured processors before every subscriber, for bus packets and direct pushes alike", async () => {
    createSession({
      inboundProcessors: [replaceSamples("inbound", 1)],
      outboundProcessors: [replaceSamples("outbound", 2)],
    });
    const heard = collectSubscriberSamples("user.audio_received", "vad.audio", "stt.audio", "tts.audio");
    await session.start();
    const expected = [
      ["vad.audio", 1],
      ["stt.audio", 1],
      ["user.audio_received", 1],
      ["tts.audio", 2],
    ];

    pushDuplexFrame();
    expect(heard).toEqual(expected);

    heard.length = 0;
    expect(session.media.pushInbound(PCM, 16_000, "turn-1", 1040)).toBe(2);
    expect(session.media.pushOutbound(PCM, 24_000, "turn-1", 1060)).toBe(2);
    expect(heard).toEqual(expected);
  });

  it("withholds a suppressed frame from every subscriber", async () => {
    const drop: AudioProcessor = { name: "drop", process: () => null };
    createSession({ inboundProcessors: [drop], outboundProcessors: [drop] });
    const heard = collectSubscriberSamples("user.audio_received", "vad.audio", "stt.audio", "tts.audio", "record.user_audio");
    await session.start();

    pushDuplexFrame();
    session.media.pushInbound(PCM, 16_000, "turn-1");

    expect(heard).toEqual([]);
    expect(session.media.lastInboundSeq).toBe(0);
  });

  it("keeps the TTS provider on a packet whose audio a processor changed", async () => {
    createSession({ outboundProcessors: [replaceSamples("outbound", 2)] });
    const ttsAudio = collectPackets(session.bus, "tts.audio");
    await session.start();
    const provider = { name: "cartesia", model: "sonic-3", region: "global", cancelled: false };

    pushPacket(session.bus, "tts.audio", "turn-1", { audio: PCM, sampleRateHz: 24_000, provider }, 1000);

    expect(ttsAudio.map((pkt) => pkt.provider)).toEqual([provider]);
  });

  it("reports a throwing processor as a pipeline error and still delivers the next frame", async () => {
    let shouldThrow = true;
    const flaky: AudioProcessor = {
      name: "flaky",
      process(frame) {
        if (shouldThrow) throw new Error("denoiser crashed");
        return frame;
      },
    };
    createSession({ inboundProcessors: [flaky] });
    const errors = collectPackets(session.bus, "pipeline.error");
    const toStt = collectPackets(session.bus, "stt.audio");
    await session.start();

    pushDuplexFrame();
    shouldThrow = false;
    pushDuplexFrame();

    expect(toStt).toHaveLength(1);
    await vi.waitFor(() => expect(errors.map((pkt) => pkt.cause.message)).toEqual(["denoiser crashed"]));
  });

  it("resets outbound processors on interruption and closes them with the session", async () => {
    const calls: string[] = [];
    createSession({
      outboundProcessors: [
        { name: "tail", process: (frame) => frame, reset: () => calls.push("reset"), close: () => calls.push("close") },
      ],
    });
    await session.start();

    pushPacket(session.bus, "interrupt.detected", "turn-1", { source: "client" }, 1000);
    await vi.waitFor(() => expect(calls).toEqual(["reset"]));
    await session.close();

    expect(calls).toEqual(["reset", "close"]);
  });
});

function replaceSamples(name: string, value: number): AudioProcessor {
  return {
    name,
    process(frame) {
      frame.bytes = new Uint8Array([value, 0]);
      return frame;
    },
  };
}
