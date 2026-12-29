import { describe, expect, it } from "vitest";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { GrokSTTPlugin } from "./stt.js";
import { createProviderServer, startBus, waitFor, waitUntil, type JsonMessage, type ProviderScript } from "./test-helpers.js";

const CREATED = JSON.stringify({ type: "transcript.created" });

function transcripts(...frames: JsonMessage[]): ProviderScript {
  return {
    audio: (socket) => {
      for (const frame of frames) socket.send(JSON.stringify({ type: "transcript.partial", ...frame }));
    },
  };
}

async function startStt(script: ProviderScript = {}, config: Record<string, unknown> = {}) {
  const server = await createProviderServer("/stt", { connect: (socket) => socket.send(CREATED), ...script });
  const plugin = new GrokSTTPlugin();
  const { bus, stop } = startBus(plugin);
  const packets = {
    interims: collectPackets(bus, "stt.interim"),
    finals: collectPackets(bus, "stt.result"),
    turnCompletes: collectPackets(bus, "eos.turn_complete"),
    usage: collectPackets(bus, "usage.recorded"),
    errors: collectPackets(bus, "stt.error"),
  };
  await plugin.initialize(bus, {
    api_key: "test",
    endpoint_url: server.endpointUrl,
    sample_rate: 16000,
    ...config,
  });
  return { ...packets, server, bus, stop };
}

describe("GrokSTTPlugin", () => {
  it("waits for transcript.created before sending binary audio", async () => {
    const { server, bus, stop } = await startStt();
    pushPacket(bus, "stt.audio", "turn-1", { audio: new Uint8Array(640) });
    await waitFor(server.audio);
    expect(server.audio).toEqual([new Uint8Array(640)]);
    expect(server.control).toEqual([]);

    await stop();
    await waitFor(server.control);
    expect(server.control).toContainEqual({ type: "audio.done" });
  });

  it("maps transcript.partial to stt.interim and stt.result", async () => {
    const segment = {
      words: [{ word: "hello" }, { word: "world" }],
      start: 0,
      duration: 1.2,
    };
    const { bus, interims, finals, turnCompletes } = await startStt(
      transcripts(
        { text: "hello", is_final: false },
        { text: "hello world", is_final: true, speech_final: false, ...segment, end_of_turn_confidence: 0.91 },
        { text: "hello world", is_final: true, speech_final: true, end_of_turn_confidence: 0.95 },
      ),
    );
    pushPacket(bus, "stt.audio", "turn-2", { audio: new Uint8Array(320) });
    await waitFor(finals, 2);
    await waitFor(turnCompletes);

    expect(interims.map((interim) => interim.text)).toEqual(["hello"]);
    expect(finals[0]).toEqual(
      expect.objectContaining({
        kind: "stt.result",
        contextId: "turn-2",
        text: "hello world",
        confidence: 0.91,
        provider: expect.objectContaining({ name: "grok", speechFinal: false, ...segment }),
      }),
    );
    expect(finals[1]).toEqual(
      expect.objectContaining({
        text: "hello world",
        confidence: 0.95,
        provider: expect.objectContaining({ speechFinal: true }),
      }),
    );
    expect(turnCompletes).toHaveLength(1);
  });

  it("asks for the final words and keeps the connection open on stt.finalize", async () => {
    const { server, bus } = await startStt();
    pushPacket(bus, "stt.finalize", "turn-3");
    await waitFor(server.control);

    expect(server.control).toEqual([{ type: "finalize" }]);
  });

  it.each([
    ["from provider duration at final", "turn-usage", { speech_final: true, duration: 1.2 }, {}, 1.2],
    [
      "under smart-turn endpointing (emit_eos_on_final=false)",
      "turn-smartturn",
      { speech_final: false, duration: 0.8 },
      { emit_eos_on_final: false },
      0.8,
    ],
  ])("emits usage.recorded with stage stt and audioSeconds %s", async (_name, contextId, frame, config, audioSeconds) => {
    const { bus, usage } = await startStt(
      transcripts({ text: "hello world", is_final: true, end_of_turn_confidence: 0.95, ...frame }),
      config,
    );
    pushPacket(bus, "stt.audio", contextId, { audio: new Uint8Array(640) });
    await waitUntil(() => usage.length >= 1);

    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId,
        stage: "stt",
        provider: "grok",
        model: "stt",
        audioSeconds,
      }),
    ]);
  });

  it("maps provider error frames to stt.error", async () => {
    const { errors } = await startStt({
      connect: (socket) => socket.send(JSON.stringify({ type: "error", message: "bad audio format" })),
    });
    await waitFor(errors);

    expect(errors[0]).toEqual(
      expect.objectContaining({
        kind: "stt.error",
        cause: expect.objectContaining({ message: "bad audio format" }),
      }),
    );
  });

  it("puts named knobs and query_params on the STT websocket URL", async () => {
    const { server } = await startStt({}, {
      sample_rate: 8000,
      encoding: "mulaw",
      language: "es",
      endpointing: 25,
      interim_results: false,
      diarize: true,
      keyterm: "Syrinx",
      smart_turn: 0.8,
      smart_turn_timeout: 1500,
      query_params: { custom_flag: "on", tag: ["a", "b"] },
    });

    for (const param of [
      "sample_rate=8000",
      "encoding=mulaw",
      "language=es",
      "endpointing=25",
      "interim_results=false",
      "diarize=true",
      "keyterm=Syrinx",
      "smart_turn=0.8",
      "smart_turn_timeout=1500",
      "custom_flag=on",
      "tag=a",
      "tag=b",
    ]) {
      expect(server.urls[0]).toContain(param);
    }
  });
});
