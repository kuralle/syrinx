import { describe, expect, it } from "vitest";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import { bytesToBase64 } from "@kuralle-syrinx/realtime";

import { createProviderServer, delay, startBus, waitUntil, type JsonMessage, type ProviderScript } from "./test-helpers.js";
import { GrokTTSPlugin } from "./tts.js";

const PCM = new Uint8Array([1, 2, 3, 4]);

function replies(byType: Record<string, JsonMessage>): ProviderScript {
  return {
    control: (socket, message) => {
      const reply = byType[String(message["type"])];
      if (reply) socket.send(JSON.stringify(reply));
    },
  };
}

async function startTts(script: ProviderScript = {}, config: Record<string, unknown> = {}) {
  const server = await createProviderServer("/v1/tts", script);
  const plugin = new GrokTTSPlugin();
  const { bus } = startBus(plugin);
  const packets = {
    audio: collectPackets(bus, "tts.audio"),
    ends: collectPackets(bus, "tts.end"),
    usage: collectPackets(bus, "usage.recorded"),
  };
  await plugin.initialize(bus, {
    api_key: "test-xai-key",
    endpoint_url: server.endpointUrl,
    ...config,
  });
  const sent = (type: string): boolean => server.control.some((message) => message["type"] === type);
  return { ...packets, server, bus, sent };
}

describe("GrokTTSPlugin", () => {
  it("streams text.delta, maps audio.delta to tts.audio and bills the synthesized characters", async () => {
    const { server, bus, audio, ends, usage } = await startTts(
      replies({
        "text.delta": { type: "audio.delta", delta: bytesToBase64(PCM) },
        "text.done": { type: "audio.done" },
      }),
      { sample_rate: 16000 },
    );
    pushPacket(bus, "tts.text", "turn-1", { text: "Hello there." });
    pushPacket(bus, "tts.done", "turn-1");
    await waitUntil(() => ends.length >= 1 && usage.length >= 1);

    expect(server.urls[0]).toContain("voice=eve");
    expect(server.urls[0]).toContain("codec=pcm");
    expect(server.urls[0]).toContain("sample_rate=16000");
    expect(server.authHeaders[0]).toBe("Bearer test-xai-key");
    expect(server.control).toEqual([
      expect.objectContaining({ type: "text.delta", delta: "Hello there." }),
      expect.objectContaining({ type: "text.done" }),
    ]);
    expect(audio).toEqual([
      expect.objectContaining({
        contextId: "turn-1",
        sampleRateHz: 16000,
        audio: PCM,
        provider: expect.objectContaining({ name: "grok", model: "eve" }),
      }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-1" })]);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-1",
        stage: "tts",
        provider: "grok",
        model: "eve",
        characters: "Hello there.".length,
      }),
    ]);
  });

  it("honors codec and bit_rate overrides on the TTS websocket URL", async () => {
    const { server } = await startTts(
      {},
      { voice_id: "ara", language: "es", codec: "mp3", bit_rate: 128000, sample_rate: 24000 },
    );
    for (const param of ["voice=ara", "language=es", "codec=mp3", "sample_rate=24000", "bit_rate=128000"]) {
      expect(server.urls[0]).toContain(param);
    }
  });

  it("sends text.clear on interrupt and does not bill the cancelled turn", async () => {
    const { server, bus, sent, usage } = await startTts(replies({ "text.clear": { type: "audio.done" } }));
    pushPacket(bus, "tts.text", "turn-x", { text: "Interrupt me." });
    await waitUntil(() => sent("text.delta"));
    pushPacket(bus, "interrupt.tts", "turn-x");
    await waitUntil(() => sent("text.clear"));
    await delay(40);

    expect(server.control).toEqual([
      expect.objectContaining({ type: "text.delta", delta: "Interrupt me." }),
      expect.objectContaining({ type: "text.clear" }),
    ]);
    expect(usage).toEqual([]);
  });
});
