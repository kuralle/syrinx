import { describe, expect, it, vi } from "vitest";
import { VoiceAgentSession, type VoiceAgentSessionConfig } from "./voice-agent-session.js";
import {
  Route,
  type AudioProcessor,
  type InteractionObservation,
  type InteractionPolicy,
  type RecordAssistantAudioPacket,
  type RecordUserAudioPacket,
  type SpeechToTextAudioPacket,
  type VoicePacket,
} from "./index.js";

const PCM = new Uint8Array([0x34, 0x12, 0xcc, 0xff]);

function newSession(
  interactionPolicy?: InteractionPolicy,
  config: Pick<VoiceAgentSessionConfig, "inboundProcessors" | "outboundProcessors"> = {},
): VoiceAgentSession {
  return new VoiceAgentSession({
    plugins: {},
    ...config,
    ...(interactionPolicy ? { interactionPolicy } : {}),
    ttsStallMs: 0,
    vaqiMissedResponseMs: 0,
    inputCadenceTimeoutMs: 0,
  });
}

function pushDuplexFrame(session: VoiceAgentSession, userAudio: Uint8Array, assistantAudio: Uint8Array): void {
  session.bus.push(Route.Media, {
    kind: "user.audio_received",
    contextId: "turn-1",
    timestampMs: 1000,
    audio: userAudio,
    sampleRateHz: 16_000,
  });
  session.bus.push(Route.Media, {
    kind: "tts.audio",
    contextId: "turn-1",
    timestampMs: 1020,
    audio: assistantAudio,
    sampleRateHz: 24_000,
  });
}

describe("VoiceAgentSession media plane", () => {
  it("gives an injected policy the caller's audio and the assistant's audio", async () => {
    const seen: Array<{ kind: string; samples: number[]; sampleRateHz: number | undefined }> = [];
    const session = newSession({
      observesAudioFrames: true,
      observe(obs: InteractionObservation) {
        if (obs.kind === "audio_frame" || obs.kind === "playout_tick") {
          seen.push({ kind: obs.kind, samples: [...(obs.audio ?? [])], sampleRateHz: obs.sampleRateHz });
        }
        return [];
      },
      reset() {},
    });
    await session.start();

    pushDuplexFrame(session, PCM, PCM);

    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { kind: "audio_frame", samples: [4660, -52], sampleRateHz: 16_000 },
      { kind: "playout_tick", samples: [4660, -52], sampleRateHz: 24_000 },
    ]);
    await session.close();
  });

  it("does not let a policy that changes its audio change what speech-to-text receives", async () => {
    const session = newSession({
      observesAudioFrames: true,
      observe(obs: InteractionObservation) {
        if (obs.kind === "audio_frame" || obs.kind === "playout_tick") obs.audio?.fill(0);
        return [];
      },
      reset() {},
    });
    const toStt: number[][] = [];
    session.bus.on<SpeechToTextAudioPacket>("stt.audio", (pkt) => {
      toStt.push([...pkt.audio]);
    });
    await session.start();
    const userAudio = PCM.slice();
    const assistantAudio = PCM.slice();

    pushDuplexFrame(session, userAudio, assistantAudio);

    await vi.waitFor(() => expect(toStt).toHaveLength(1));
    expect(toStt[0]).toEqual([...PCM]);
    expect([...userAudio]).toEqual([...PCM]);
    expect([...assistantAudio]).toEqual([...PCM]);
    await session.close();
  });

  it("sends recording audio to a listener that subscribes after the session started", async () => {
    const session = newSession();
    let processed = 0;
    session.bus.on("tts.audio", () => {
      processed += 1;
    });
    await session.start();
    pushDuplexFrame(session, PCM, PCM);
    await vi.waitFor(() => expect(processed).toBe(1));

    const user: number[][] = [];
    const assistant: number[][] = [];
    session.bus.on<RecordUserAudioPacket>("record.user_audio", (pkt) => {
      user.push([...pkt.audio]);
    });
    session.bus.on<RecordAssistantAudioPacket>("record.assistant_audio", (pkt) => {
      assistant.push([...pkt.audio]);
    });
    const later = new Uint8Array([1, 0, 2, 0]);
    pushDuplexFrame(session, later, later);

    await vi.waitFor(() => {
      expect(user).toHaveLength(1);
      expect(assistant).toHaveLength(1);
    });
    expect(user[0]).toEqual([...later]);
    expect(assistant[0]).toEqual([...later]);
    await session.close();
  });

  it("sends recording audio to a reader of bus.allPackets when no handler is registered", async () => {
    const session = newSession();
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

    pushDuplexFrame(session, PCM, PCM);

    await vi.waitFor(() => {
      expect(kinds).toContain("record.user_audio");
      expect(kinds).toContain("record.assistant_audio");
    });
    await session.close();
  });

  it("reports assistant audio with an odd byte count as a pipeline error", async () => {
    const session = newSession();
    const errors: VoicePacket[] = [];
    session.bus.on("pipeline.error", (pkt) => {
      errors.push(pkt);
    });
    await session.start();

    pushDuplexFrame(session, PCM, new Uint8Array(5));

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    await session.close();
  });

  it("gives a policy that does not observe audio no audio frames and no assistant samples", async () => {
    const seen: InteractionObservation[] = [];
    const session = newSession({
      observe(obs: InteractionObservation) {
        if (obs.kind === "audio_frame" || obs.kind === "playout_tick") seen.push(obs);
        return [];
      },
      reset() {},
    });
    await session.start();

    pushDuplexFrame(session, PCM, PCM);

    expect(seen).toEqual([{ kind: "playout_tick", contextId: "turn-1", timestampMs: 1020, ttsActive: true }]);
    await session.close();
  });

  it("runs configured processors before every subscriber, for bus packets and direct pushes alike", async () => {
    const session = newSession(undefined, {
      inboundProcessors: [replaceSamples("inbound", 1)],
      outboundProcessors: [replaceSamples("outbound", 2)],
    });
    const heard: Array<[string, number]> = [];
    for (const kind of ["user.audio_received", "vad.audio", "stt.audio", "tts.audio"] as const) {
      session.bus.on(kind, (pkt) => {
        heard.push([kind, pkt.audio[0]!]);
      });
    }
    await session.start();
    const expected = [
      ["vad.audio", 1],
      ["stt.audio", 1],
      ["user.audio_received", 1],
      ["tts.audio", 2],
    ];

    pushDuplexFrame(session, PCM, PCM);
    expect(heard).toEqual(expected);

    heard.length = 0;
    expect(session.media.pushInbound(PCM, 16_000, "turn-1", 1040)).toBe(2);
    expect(session.media.pushOutbound(PCM, 24_000, "turn-1", 1060)).toBe(2);
    expect(heard).toEqual(expected);
    await session.close();
  });

  it("withholds a suppressed frame from every subscriber", async () => {
    const drop: AudioProcessor = { name: "drop", process: () => null };
    const session = newSession(undefined, { inboundProcessors: [drop], outboundProcessors: [drop] });
    const heard: string[] = [];
    for (const kind of ["user.audio_received", "vad.audio", "stt.audio", "tts.audio", "record.user_audio"]) {
      session.bus.on(kind, () => {
        heard.push(kind);
      });
    }
    await session.start();

    pushDuplexFrame(session, PCM, PCM);
    session.media.pushInbound(PCM, 16_000, "turn-1");

    expect(heard).toEqual([]);
    expect(session.media.lastInboundSeq).toBe(0);
    await session.close();
  });

  it("keeps the TTS provider on a packet whose audio a processor changed", async () => {
    const session = newSession(undefined, { outboundProcessors: [replaceSamples("outbound", 2)] });
    const providers: unknown[] = [];
    session.bus.on("tts.audio", (pkt) => {
      providers.push(pkt.provider);
    });
    await session.start();
    const provider = { name: "cartesia", model: "sonic-3", region: "global", cancelled: false };

    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn-1",
      timestampMs: 1000,
      audio: PCM,
      sampleRateHz: 24_000,
      provider,
    });

    expect(providers).toEqual([provider]);
    await session.close();
  });

  it("reports a throwing processor as a pipeline error and still delivers the next frame", async () => {
    let shouldThrow = true;
    const session = newSession(undefined, {
      inboundProcessors: [
        {
          name: "flaky",
          process(frame) {
            if (shouldThrow) throw new Error("denoiser crashed");
            return frame;
          },
        },
      ],
    });
    const messages: string[] = [];
    let toStt = 0;
    session.bus.on("pipeline.error", (pkt) => {
      messages.push(pkt.cause.message);
    });
    session.bus.on("stt.audio", () => {
      toStt += 1;
    });
    await session.start();

    pushDuplexFrame(session, PCM, PCM);
    shouldThrow = false;
    pushDuplexFrame(session, PCM, PCM);

    expect(toStt).toBe(1);
    await vi.waitFor(() => expect(messages).toEqual(["denoiser crashed"]));
    await session.close();
  });

  it("resets outbound processors on interruption and closes them with the session", async () => {
    const calls: string[] = [];
    const session = newSession(undefined, {
      outboundProcessors: [
        { name: "tail", process: (frame) => frame, reset: () => calls.push("reset"), close: () => calls.push("close") },
      ],
    });
    await session.start();

    session.bus.push(Route.Critical, {
      kind: "interrupt.detected",
      contextId: "turn-1",
      timestampMs: 1000,
      source: "client",
    });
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
