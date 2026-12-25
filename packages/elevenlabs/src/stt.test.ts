import { describe, expect, it } from "vitest";
import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { ElevenLabsSTTPlugin } from "./stt.js";
import { createProviderServer, startBus, waitUntil, type ProviderScript } from "./test-helpers.js";

async function startStt(message: ProviderScript["message"], config: Record<string, unknown> = {}) {
  const server = await createProviderServer("/v1/speech-to-text/realtime", {
    connect: (send) => send({ message_type: "session_started", session_id: "s1", config: {} }),
    message,
  });
  const plugin = new ElevenLabsSTTPlugin();
  const { bus } = startBus(plugin);
  const packets = {
    interims: collectPackets(bus, "stt.interim"),
    finals: collectPackets(bus, "stt.result"),
    usage: collectPackets(bus, "usage.recorded"),
  };
  await plugin.initialize(bus, { api_key: "test-el-key", endpoint_url: server.endpointUrl, ...config });
  return { ...packets, server, bus, plugin };
}

describe("ElevenLabsSTTPlugin", () => {
  it("declares and streams ulaw_8000 caller audio untouched", async () => {
    const { server, bus, plugin } = await startStt(undefined, { audio_format: "ulaw_8000" });
    expect(plugin.audioCapabilities).toEqual({
      supportedInputFormats: [{ encoding: "mulaw", sampleRateHz: 8000, channels: 1 }],
    });
    const audio = Uint8Array.from({ length: 159 }, (_, i) => i);
    pushPacket(bus, "stt.audio", "turn-1", { audio, encoding: "mulaw" });
    await waitUntil(() => server.received.length >= 1);
    expect(server.urls[0]).toContain("audio_format=ulaw_8000");
    expect(server.received[0]).toMatchObject({
      sample_rate: 8000,
      audio_base_64: Buffer.from(audio).toString("base64"),
    });
  });

  it("refuses A-law, which Scribe does not accept", async () => {
    await expect(
      new ElevenLabsSTTPlugin().initialize(new PipelineBusImpl(), { api_key: "test", audio_format: "alaw_8000" }),
    ).rejects.toThrow(/does not accept A-law/);
  });

  it("maps partial_transcript → stt.interim and committed_transcript → stt.result with usage", async () => {
    const { server, bus, interims, finals, usage } = await startStt(
      (send, message) => {
        if (message["commit"] === true) {
          send({ message_type: "partial_transcript", text: "hello" });
          send({ message_type: "committed_transcript", text: "hello world" });
        } else if (message["message_type"] === "input_audio_chunk" && message["commit"] === false) {
          send({ message_type: "partial_transcript", text: "hel" });
        }
      },
      { sample_rate: 16000, model: "scribe_v2_realtime" },
    );
    pushPacket(bus, "stt.audio", "turn-1", { audio: new Uint8Array(640) });
    await waitUntil(() => interims.length >= 1);
    pushPacket(bus, "stt.finalize", "turn-1");
    await waitUntil(() => finals.length >= 1 && usage.length >= 1);

    expect(server.apiKeys[0]).toBe("test-el-key");
    expect(server.urls[0]).toContain("model_id=scribe_v2_realtime");
    expect(server.urls[0]).toContain("audio_format=pcm_16000");
    expect(server.urls[0]).toContain("commit_strategy=manual");
    for (const commit of [false, true]) {
      expect(server.received).toContainEqual(expect.objectContaining({ message_type: "input_audio_chunk", commit }));
    }
    expect(interims.map((i) => i.text)).toEqual(expect.arrayContaining(["hel", "hello"]));
    expect(finals).toEqual([
      expect.objectContaining({
        kind: "stt.result",
        contextId: "turn-1",
        text: "hello world",
        provider: expect.objectContaining({ name: "elevenlabs", model: "scribe_v2_realtime" }),
      }),
    ]);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-1",
        stage: "stt",
        provider: "elevenlabs",
        model: "scribe_v2_realtime",
        audioSeconds: 0.02,
      }),
    ]);
  });

  it("bills each committed segment's audio delta once (multi-segment, no double-bill)", async () => {
    const segments = ["one", "two"];
    const { bus, usage } = await startStt(
      (send, message) => {
        if (message["commit"] === true) send({ message_type: "committed_transcript", text: segments.shift() });
      },
      { sample_rate: 16000, model: "scribe_v2_realtime", emit_eos_on_final: false },
    );
    for (const count of [1, 2]) {
      pushPacket(bus, "stt.audio", "turn-multi", { audio: new Uint8Array(320) });
      pushPacket(bus, "stt.finalize", "turn-multi");
      await waitUntil(() => usage.length >= count);
    }

    expect(usage).toHaveLength(2);
    expect(usage[0]?.audioSeconds).toBeCloseTo(0.01, 6);
    expect(usage[1]?.audioSeconds).toBeCloseTo(0.01, 6);
  });
});
