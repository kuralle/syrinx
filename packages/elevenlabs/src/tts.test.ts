import { describe, expect, it } from "vitest";
import { PipelineBusImpl, VoiceAgentSession, type TtsWordTimestamp } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import { attributionKey } from "@kuralle-syrinx/tts-core";

import { createProviderServer, delay, startBus, waitUntil, type ProviderScript } from "./test-helpers.js";
import { ElevenLabsTTSPlugin, ElevenLabsWireProtocol } from "./tts.js";

const TTS_PATH = "/v1/text-to-speech/voice/multi-stream-input";
const VOICE_SETTINGS = { stability: 0.5, similarity_boost: 0.75 };

function createProtocol(): ElevenLabsWireProtocol {
  return new ElevenLabsWireProtocol({
    modelId: "eleven_flash_v2_5",
    audioFormat: { encoding: "pcm_s16le", sampleRateHz: 16000, channels: 1 },
    voiceSettings: VOICE_SETTINGS,
  });
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function startTts(message: ProviderScript["message"], config: Record<string, unknown> = {}) {
  const server = await createProviderServer(TTS_PATH, { message });
  const plugin = new ElevenLabsTTSPlugin();
  const { bus } = startBus(plugin);
  const packets = {
    audio: collectPackets(bus, "tts.audio"),
    ends: collectPackets(bus, "tts.end"),
    usage: collectPackets(bus, "usage.recorded"),
  };
  await plugin.initialize(bus, {
    api_key: "test-el-key",
    endpoint_url: server.endpointUrl,
    voice_id: "voice-test",
    model_id: "eleven_flash_v2_5",
    ...config,
  });
  return { ...packets, server, bus, plugin };
}

describe("ElevenLabsWireProtocol", () => {
  const protocol = createProtocol();

  it("encodes multi-stream text/flush/cancel/close frames", () => {
    const key = attributionKey("turn-1");
    expect(protocol.encodeText(key, "Hello ").map((f) => JSON.parse(String(f)))).toEqual([
      { text: " ", context_id: "turn-1", voice_settings: VOICE_SETTINGS },
      { text: "Hello ", context_id: "turn-1" },
    ]);
    expect(JSON.parse(String(protocol.encodeFinish("turn-1", [key])[0]))).toEqual({
      context_id: "turn-1",
      flush: true,
    });
    expect(JSON.parse(String(protocol.encodeCancel(key, "turn-1")[0]))).toEqual({
      context_id: "turn-1",
      close_context: true,
    });
    expect(JSON.parse(String(protocol.encodeClose()[0]))).toEqual({ close_socket: true });
  });

  it("bills usage on the audio frame (once), and emits context_end on final", () => {
    const key = attributionKey("turn-a");
    protocol.encodeText(key, "Hi");
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const audioFrame = JSON.stringify({ audio: base64(pcm), contextId: "turn-a" });
    const events = protocol.decode(audioFrame, false);
    expect(events).toEqual([
      expect.objectContaining({ type: "audio", key, pcm }),
      expect.objectContaining({ type: "sideband", key }),
    ]);
    const sideband = events[1] as Extract<(typeof events)[number], { type: "sideband" }>;
    expect(sideband.build("turn-a", 1)).toEqual(
      expect.objectContaining({
        kind: "usage.recorded",
        stage: "tts",
        provider: "elevenlabs",
        model: "eleven_flash_v2_5",
        characters: 2,
      }),
    );

    const again = protocol.decode(audioFrame, false);
    expect(again).toEqual([expect.objectContaining({ type: "audio", key, pcm })]);

    const done = protocol.decode(JSON.stringify({ isFinal: true, contextId: "turn-a" }), false);
    expect(done).toEqual([expect.objectContaining({ type: "context_end", key })]);
  });

  it("does not bill a rejected empty final (audio:null, no synthesis)", () => {
    const key = attributionKey("turn-reject");
    protocol.encodeText(key, "rejected");
    const done = protocol.decode(JSON.stringify({ audio: null, isFinal: true, contextId: "turn-reject" }), false);
    expect(done).toEqual([expect.objectContaining({ type: "context_end", key })]);
  });

  it("does not bill cancelled contexts", () => {
    const key = attributionKey("turn-cancel");
    protocol.encodeText(key, "This will cancel");
    protocol.encodeCancel(key, "turn-cancel");
    const done = protocol.decode(JSON.stringify({ is_final: true, context_id: "turn-cancel" }), false);
    expect(done).toEqual([expect.objectContaining({ type: "context_end", key })]);
  });
});

function alignmentOf(text: string, startMs: number, charMs: number) {
  const chars = [...text];
  return {
    chars,
    charStartTimesMs: chars.map((_, index) => startMs + index * charMs),
    charDurationsMs: chars.map(() => charMs),
  };
}

describe("ElevenLabs character alignment", () => {
  const AUDIO_100MS = Buffer.alloc(3_200).toString("base64");

  function openContext(contextId: string, text: string) {
    const protocol = createProtocol();
    protocol.encodeText(attributionKey(contextId), text);
    const receive = (frame: Record<string, unknown>): TtsWordTimestamp[] =>
      protocol
        .decode(JSON.stringify({ contextId, ...frame }), false)
        .flatMap((event) => (event.type === "sideband" ? [event.build(contextId, 1)] : []))
        .map((packet) => packet as { readonly kind: string; readonly words?: readonly TtsWordTimestamp[] })
        .flatMap((packet) => (packet.kind === "tts.word_timestamps" ? [...(packet.words ?? [])] : []));
    return receive;
  }

  it("folds characters into words, carrying a word split across frames", () => {
    const receive = openContext("c1", "Hello world");
    expect(receive({ audio: AUDIO_100MS, alignment: alignmentOf("Hello wo", 0, 10) })).toEqual([
      { word: "Hello", startMs: 0, endMs: 50 },
    ]);
    expect(receive({ audio: AUDIO_100MS, alignment: alignmentOf("rld ", 80, 10) })).toEqual([
      { word: "world", startMs: 60, endMs: 110 },
    ]);
  });

  it("releases the last word when the context finishes", () => {
    const receive = openContext("c1", "Hi you");
    expect(receive({ audio: AUDIO_100MS, alignment: alignmentOf("Hi you", 0, 10) })).toEqual([
      { word: "Hi", startMs: 0, endMs: 20 },
    ]);
    expect(receive({ isFinal: true })).toEqual([{ word: "you", startMs: 30, endMs: 60 }]);
  });

  it("offsets chunk-relative times by the audio already received", () => {
    const receive = openContext("c1", "One two ");
    expect(receive({ audio: AUDIO_100MS, alignment: alignmentOf("One ", 0, 20) })).toEqual([
      { word: "One", startMs: 0, endMs: 60 },
    ]);
    expect(receive({ audio: AUDIO_100MS, alignment: alignmentOf("two ", 0, 20) })).toEqual([
      { word: "two", startMs: 100, endMs: 160 },
    ]);
  });

  it("prefers the normalized alignment and ignores frames without one", () => {
    const receive = openContext("c1", "$5 now");
    expect(
      receive({
        audio: AUDIO_100MS,
        alignment: alignmentOf("$5 ", 0, 10),
        normalizedAlignment: alignmentOf("five dollars ", 0, 5),
      }).map((word) => word.word),
    ).toEqual(["five", "dollars"]);
    expect(receive({ audio: AUDIO_100MS, alignment: null })).toEqual([]);
  });

  it("commits the exact heard prefix on a barge-in", async () => {
    const reply = "Alpha beta gamma delta.";
    const { endpointUrl } = await createProviderServer(TTS_PATH, {
      message: (send, message) => {
        if (typeof message["text"] !== "string" || message["text"].trim() === "") return;
        send({
          audio: base64(new Uint8Array(32 * 2_300)),
          contextId: message["context_id"],
          alignment: alignmentOf(reply, 0, 100),
        });
      },
    });
    const session = new VoiceAgentSession({
      plugins: { tts: { api_key: "test", endpoint_url: endpointUrl, voice_id: "v", sample_rate: 16000 } },
      endpointingOwner: "timer",
    });
    session.registerPlugin("tts", new ElevenLabsTTSPlugin());
    const audio = collectPackets(session.bus, "tts.audio");
    const timestamps = collectPackets(session.bus, "tts.word_timestamps");
    const metrics = collectPackets(session.bus, "metric.conversation");
    const precision = (): string[] =>
      metrics.filter((metric) => metric.name === "heard_prefix.precision").map((metric) => metric.value);
    await session.start();

    const contextId = "turn-1";
    pushPacket(session.bus, "llm.delta", contextId, { text: reply });
    pushPacket(session.bus, "llm.done", contextId, { text: reply });
    await waitUntil(() => audio.length > 0 && timestamps.flatMap((packet) => packet.words).length >= 3);
    pushPacket(session.bus, "tts.playout_progress", contextId, { playedOutMs: 1_050, complete: false });
    await delay(20);
    pushPacket(session.bus, "interrupt.detected", contextId, { source: "client" });
    await waitUntil(() => precision().length === 1);

    expect(precision()).toEqual(["exact"]);
    expect(session.committedTranscript(contextId)).toEqual([
      expect.objectContaining({ role: "assistant", text: "Alpha beta" }),
    ]);
    await session.close();
  });
});

describe("ElevenLabsTTSPlugin", () => {
  it.each([
    ["ulaw_8000", "mulaw"],
    ["alaw_8000", "alaw"],
  ] as const)("declares %s output as %s and forwards odd-length frames untouched", async (wire, encoding) => {
    const { server, bus, plugin, audio } = await startTts(
      (send, message) => {
        if (message["text"] === "Hi.") send({ audio: base64(new Uint8Array([1, 2, 3])), contextId: message["context_id"] });
      },
      { output_format: wire },
    );
    expect(plugin.audioCapabilities).toEqual({
      supportedOutputFormats: [{ encoding, sampleRateHz: 8000, channels: 1 }],
    });
    pushPacket(bus, "tts.text", "turn-g711", { text: "Hi." });
    await waitUntil(() => audio.length === 1);
    expect(audio[0]).toMatchObject({ encoding, sampleRateHz: 8000 });
    expect(Array.from(audio[0]!.audio)).toEqual([1, 2, 3]);
    expect(server.urls[0]).toContain(`output_format=${wire}`);
  });

  it("refuses a compressed output format", async () => {
    await expect(
      new ElevenLabsTTSPlugin().initialize(new PipelineBusImpl(), { api_key: "test", output_format: "mp3_44100_128" }),
    ).rejects.toThrow(/got mp3_44100_128/);
  });

  it("streams multi-context frames over xi-api-key auth and emits usage on final", async () => {
    const text = "Hello there.";
    const { server, bus, audio, ends, usage } = await startTts(
      (send, message) => {
        const contextId = message["context_id"];
        if (message["text"] === text) send({ audio: base64(new Uint8Array([1, 2, 3, 4])), contextId });
        if (message["flush"] === true) send({ isFinal: true, contextId });
      },
      { sample_rate: 16000 },
    );
    pushPacket(bus, "tts.text", "turn-usage", { text });
    pushPacket(bus, "tts.done", "turn-usage", { text });
    await waitUntil(() => ends.length >= 1 && usage.length >= 1 && audio.length >= 1);

    expect(server.urls[0]).toContain("model_id=");
    expect(server.urls[0]).toContain("output_format=pcm_16000");
    expect(server.urls[0]).toContain("sync_alignment=true");
    expect(server.urls[0]).toContain("auto_mode=true");
    expect(server.urls[0]).not.toContain("test-el-key");
    expect(server.apiKeys[0]).toBe("test-el-key");
    expect(server.received).toEqual([
      expect.objectContaining({ text: " ", context_id: "turn-usage" }),
      expect.objectContaining({ text, context_id: "turn-usage" }),
      expect.objectContaining({ context_id: "turn-usage", flush: true }),
    ]);
    expect(audio).toEqual([
      expect.objectContaining({ contextId: "turn-usage", audio: new Uint8Array([1, 2, 3, 4]) }),
    ]);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-usage",
        stage: "tts",
        provider: "elevenlabs",
        model: "eleven_flash_v2_5",
        characters: text.length,
      }),
    ]);
  });

  it("leaves the pacing to a chunk schedule when one is set", async () => {
    const { server } = await startTts(() => undefined, { generation_config: { chunk_length_schedule: [50, 120] } });
    expect(server.urls[0]).toContain("auto_mode=false");
  });

  it("cancels active contexts without billing", async () => {
    const { server, bus, usage } = await startTts(undefined);
    pushPacket(bus, "tts.text", "turn-interrupt", { text: "This will be interrupted." });
    await delay(20);
    pushPacket(bus, "interrupt.tts", "turn-interrupt");
    await delay(40);

    expect(server.received).toEqual([
      expect.objectContaining({ context_id: "turn-interrupt", text: " " }),
      expect.objectContaining({ context_id: "turn-interrupt", text: "This will be interrupted." }),
      expect.objectContaining({ context_id: "turn-interrupt", close_context: true }),
    ]);
    expect(usage).toEqual([]);
  });
});
