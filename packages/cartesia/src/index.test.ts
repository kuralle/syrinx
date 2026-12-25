import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  PipelineBusImpl,
  Route,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TextToSpeechWordTimestampsPacket,
  type TtsErrorPacket,
  type UsageRecordedPacket,
} from "@kuralle-syrinx/core";
import { attributionKey } from "@kuralle-syrinx/tts-core";

import { CartesiaTTSPlugin, CartesiaWireProtocol } from "./index.js";

let servers: WebSocketServer[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          for (const client of server.clients) client.terminate();
          server.close(() => resolve());
        }),
    ),
  );
});

async function createLocalServer(onConnection: (socket: WebSocket, requestUrl: string, apiKeyHeader: string) => void): Promise<string> {
  const server = await new Promise<WebSocketServer>((resolve) => {
    let nextServer: WebSocketServer;
    nextServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => {
      resolve(nextServer);
    });
  });
  servers.push(server);
  server.on("connection", (socket, request) => {
    const header = request.headers["x-api-key"];
    onConnection(socket, request.url ?? "", Array.isArray(header) ? header[0] ?? "" : header ?? "");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return `ws://127.0.0.1:${address.port}/tts/websocket`;
}

function startBus(bus: PipelineBusImpl): Promise<void> {
  return bus.start();
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for Cartesia test condition");
}

describe("CartesiaTTSPlugin", () => {
  it.each([
    ["pcm_mulaw", "mulaw"],
    ["pcm_alaw", "alaw"],
  ] as const)("declares %s output as %s and forwards odd-length frames untouched", async (wire, encoding) => {
    const outgoing: Array<Record<string, unknown>> = [];
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        outgoing.push(msg);
        socket.send(JSON.stringify({ type: "chunk", context_id: msg["context_id"], data: Buffer.from([1, 2, 3]).toString("base64"), done: false }));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    await plugin.initialize(bus, { api_key: "test", voice_id: "voice", endpoint_url: endpointUrl, output_encoding: wire, sample_rate: 8000 });
    expect(plugin.audioCapabilities).toEqual({
      supportedOutputFormats: [{ encoding, sampleRateHz: 8000, channels: 1 }],
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-g711", timestampMs: Date.now(), text: "Hi." });
    await waitForCondition(() => audio.length === 1);
    expect(audio[0]).toMatchObject({ encoding, sampleRateHz: 8000 });
    expect(Array.from(audio[0]!.audio)).toEqual([1, 2, 3]);
    expect(outgoing[0]?.["output_format"]).toEqual({ container: "raw", encoding: wire, sample_rate: 8000 });
    await plugin.close();
    bus.stop();
    await started;
  });

  it("refuses an output encoding the media plane cannot carry", async () => {
    await expect(
      new CartesiaTTSPlugin().initialize(new PipelineBusImpl(), { api_key: "test", output_encoding: "pcm_f32le" }),
    ).rejects.toThrow(/must be pcm_s16le, pcm_mulaw or pcm_alaw, got pcm_f32le/);
  });

  it("emits usage.recorded with stage tts and characters equal to synthesized text length", async () => {
    const text = "Hello there.";
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.transcript === text) {
          socket.send(JSON.stringify({
            type: "chunk",
            context_id: msg.context_id,
            data: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64"),
            done: false,
            status_code: 206,
          }));
        }
        if (msg.context_id === "turn-usage" && msg.continue === false) {
          socket.send(JSON.stringify({
            type: "done",
            context_id: "turn-usage",
            done: true,
            status_code: 206,
          }));
        }
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const ends: TextToSpeechEndPacket[] = [];
    const usage: UsageRecordedPacket[] = [];
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });
    bus.on("usage.recorded", (pkt) => {
      usage.push(pkt as UsageRecordedPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-3",
      sample_rate: 16000,
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-usage",
      timestampMs: Date.now(),
      text,
    });
    bus.push(Route.Main, {
      kind: "tts.done",
      contextId: "turn-usage",
      timestampMs: Date.now(),
      text,
    });
    await waitForCondition(() => ends.length >= 1 && usage.length >= 1);

    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-usage",
        stage: "tts",
        provider: "cartesia",
        model: "sonic-3",
        characters: text.length,
      }),
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("streams text over one authenticated websocket without leaking the API key in the URL", async () => {
    const receivedRequests: any[] = [];
    const endpointUrl = await createLocalServer((socket, requestUrl, apiKeyHeader) => {
      expect(requestUrl).toContain("cartesia_version=");
      expect(requestUrl).not.toContain("test-cartesia-key");
      expect(apiKeyHeader).toBe("test-cartesia-key");
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        receivedRequests.push(msg);
        if (msg.transcript === "Hello there.") {
          socket.send(JSON.stringify({
            type: "chunk",
            context_id: msg.context_id,
            data: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64"),
            done: false,
            status_code: 206,
          }));
        }
        if (msg.context_id === "turn-1" && msg.continue === false) {
          socket.send(JSON.stringify({
            type: "done",
            context_id: "turn-1",
            done: true,
            status_code: 206,
          }));
        }
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
      sample_rate: 16000,
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-1",
      timestampMs: Date.now(),
      text: "Hello there.",
    });
    bus.push(Route.Main, {
      kind: "tts.done",
      contextId: "turn-1",
      timestampMs: Date.now(),
      text: "Hello there.",
    });
    await waitForCondition(() => receivedRequests.length >= 2 && audio.length >= 1 && ends.length >= 1);

    expect(receivedRequests).toEqual([
      expect.objectContaining({
        context_id: "turn-1",
        continue: true,
        transcript: "Hello there.",
      }),
      expect.objectContaining({
        context_id: "turn-1",
        continue: false,
        flush: true,
        transcript: "",
      }),
    ]);
    expect(audio).toEqual([
      expect.objectContaining({
        contextId: "turn-1",
        audio: new Uint8Array([1, 2, 3, 4]),
      }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-1" })]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("cancels active Cartesia contexts on TTS interruption", async () => {
    const receivedRequests: any[] = [];
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        receivedRequests.push(JSON.parse(data.toString()));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-interrupt",
      timestampMs: Date.now(),
      text: "This will be interrupted.",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    bus.push(Route.Critical, {
      kind: "interrupt.tts",
      contextId: "turn-interrupt",
      timestampMs: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(receivedRequests).toEqual([
      expect.objectContaining({
        context_id: "turn-interrupt",
        continue: true,
      }),
      {
        context_id: "turn-interrupt",
        cancel: true,
      },
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("drops late Cartesia audio and done frames for cancelled contexts", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.cancel === true) {
          socket.send(JSON.stringify({
            context_id: msg.context_id,
            data: Buffer.from([9, 8, 7, 6]).toString("base64"),
          }));
          socket.send(JSON.stringify({
            context_id: msg.context_id,
            done: true,
          }));
        }
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];

    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-cancelled",
      timestampMs: Date.now(),
      text: "This generation will be cancelled.",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    bus.push(Route.Critical, {
      kind: "interrupt.tts",
      contextId: "turn-cancelled",
      timestampMs: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(audio).toEqual([]);
    expect(ends).toEqual([]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits tts.end when Cartesia streams audio but never acknowledges flush", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.transcript !== "Hello there.") return;
        socket.send(JSON.stringify({
          type: "chunk",
          context_id: msg.context_id,
          data: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64"),
          done: false,
          status_code: 206,
        }));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
      finish_timeout_ms: 20,
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-timeout-end",
      timestampMs: Date.now(),
      text: "Hello there.",
    });
    bus.push(Route.Main, {
      kind: "tts.done",
      contextId: "turn-timeout-end",
      timestampMs: Date.now(),
      text: "Hello there.",
    });
    await waitForCondition(() => ends.length >= 1);

    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-timeout-end" })]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits a typed TTS error and closes the context when Cartesia returns an error frame", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        socket.send(JSON.stringify({
          type: "error",
          done: true,
          title: "Invalid model",
          message: "The model is not valid.",
          error_code: "model_not_found",
          status_code: 400,
          context_id: msg.context_id,
        }));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const errors: TtsErrorPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "bad-model",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-error",
      timestampMs: Date.now(),
      text: "This will fail.",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-error",
        component: "tts",
      }),
    ]);
    expect(errors[0]!.cause.message).toContain("Invalid model");
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-error" })]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("surfaces Cartesia error field text in tts.error cause.message", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        socket.send(JSON.stringify({
          type: "error",
          context_id: msg.context_id,
          status_code: 400,
          done: true,
          error: "Model sunsetted: The requested model has been sunsetted and is no longer available.",
        }));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "bad-model",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-x",
      timestampMs: Date.now(),
      text: "This will fail.",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-x",
        component: "tts",
      }),
    ]);
    expect(errors[0]!.cause.message).toContain("Model sunsetted");

    await plugin.close();
    bus.stop();
    await started;
  });

  it("turns malformed provider messages into TTS errors instead of throwing from the websocket listener", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", () => {
        socket.send("{not-json");
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-malformed",
      timestampMs: Date.now(),
      text: "Trigger malformed provider frame.",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-malformed",
        component: "tts",
      }),
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("rejects malformed Cartesia audio payloads before playback", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        socket.send(JSON.stringify({
          type: "chunk",
          context_id: msg.context_id,
          data: "not-base64",
          done: false,
          status_code: 206,
        }));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const errors: TtsErrorPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-malformed-audio",
      timestampMs: Date.now(),
      text: "Trigger malformed provider audio.",
    });
    await waitForCondition(() => errors.length > 0);
    bus.push(Route.Main, {
      kind: "tts.done",
      contextId: "turn-malformed-audio",
      timestampMs: Date.now(),
    });
    await waitForCondition(() => ends.length > 0);

    expect(audio).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-malformed-audio",
        component: "tts",
        cause: expect.objectContaining({
          message: "Cartesia TTS provider audio data must be valid base64",
        }),
      }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-malformed-audio" })]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits tts.error for odd-length PCM16 provider audio without throwing into the bus pump", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        socket.send(JSON.stringify({
          type: "chunk",
          context_id: msg.context_id,
          data: Buffer.from(new Uint8Array([1, 2, 3])).toString("base64"),
          done: false,
          status_code: 206,
        }));
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-odd-pcm",
      timestampMs: Date.now(),
      text: "Trigger odd PCM.",
    });
    await waitForCondition(() => errors.length > 0);

    expect(audio).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-odd-pcm",
        component: "tts",
        cause: expect.objectContaining({
          message: expect.stringMatching(/even number of bytes/i),
        }),
      }),
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("ignores the empty-data flush_done acknowledgement instead of treating it as malformed audio", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.transcript === "Hello there.") {
          socket.send(JSON.stringify({
            type: "chunk",
            context_id: msg.context_id,
            data: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64"),
            done: false,
            status_code: 206,
          }));
        }
        if (msg.context_id === "turn-flush" && msg.continue === false) {
          socket.send(JSON.stringify({
            type: "flush_done",
            context_id: "turn-flush",
            data: "",
            done: false,
            status_code: 206,
            flush_done: true,
          }));
          socket.send(JSON.stringify({
            type: "done",
            context_id: "turn-flush",
            done: true,
            status_code: 200,
          }));
        }
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const errors: TtsErrorPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
      sample_rate: 16000,
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-flush",
      timestampMs: Date.now(),
      text: "Hello there.",
    });
    bus.push(Route.Main, {
      kind: "tts.done",
      contextId: "turn-flush",
      timestampMs: Date.now(),
    });
    await waitForCondition(() => ends.length >= 1);

    expect(errors).toEqual([]);
    expect(audio).toEqual([
      expect.objectContaining({
        contextId: "turn-flush",
        audio: new Uint8Array([1, 2, 3, 4]),
      }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-flush" })]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("fails active contexts when the Cartesia websocket closes before provider done", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", () => {
        socket.close(1011, "provider restart");
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.error", (pkt) => {
      errors.push(pkt as TtsErrorPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
    });
    bus.push(Route.Main, {
      kind: "tts.text",
      contextId: "turn-close",
      timestampMs: Date.now(),
      text: "This context should fail if the provider closes.",
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-close",
        component: "tts",
        cause: expect.objectContaining({
          message: expect.stringContaining("WebSocket closed unexpectedly"),
        }),
      }),
    ]));

    await plugin.close();
    bus.stop();
    await started;
  });

  it("honors add_timestamps, output encoding/container overrides, and generation_config passthrough on speak frames", async () => {
    const protocol = new CartesiaWireProtocol({
      modelId: "sonic-3",
      voiceId: "voice-x",
      sampleRate: 16000,
      language: "en",
      audioFormat: { encoding: "pcm_s16le", sampleRateHz: 16000, channels: 1 },
      addTimestamps: false,
      outputContainer: "raw",
      outputEncoding: "pcm_f32le",
      generationConfig: { speed: 1.2, volume: 0.9 },
    });
    const key = attributionKey("turn-cfg");
    const frames = protocol.encodeText(key, "Hello.").map((f) => JSON.parse(String(f)));
    expect(frames).toEqual([
      expect.objectContaining({
        model_id: "sonic-3",
        transcript: "Hello.",
        context_id: key,
        continue: true,
        add_timestamps: false,
        speed: 1.2,
        volume: 0.9,
        output_format: {
          container: "raw",
          encoding: "pcm_f32le",
          sample_rate: 16000,
        },
      }),
    ]);
  });

  it("defaults add_timestamps true and pcm_s16le/raw on speak frames when unset", async () => {
    const received: Array<Record<string, unknown>> = [];
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        received.push(msg);
        if (msg["transcript"] === "Hi.") {
          socket.send(JSON.stringify({
            type: "chunk",
            context_id: msg["context_id"],
            data: Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64"),
            done: false,
            status_code: 206,
          }));
        }
        if (msg["continue"] === false) {
          socket.send(JSON.stringify({ type: "done", context_id: msg["context_id"], done: true, status_code: 200 }));
        }
      });
    });
    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
      sample_rate: 16000,
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-default-cfg", timestampMs: Date.now(), text: "Hi." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-default-cfg", timestampMs: Date.now() });
    await waitForCondition(() => ends.length >= 1);

    expect(received[0]).toEqual(
      expect.objectContaining({
        add_timestamps: true,
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 16000 },
      }),
    );

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits tts.word_timestamps from Cartesia's real top-level parallel-array timestamp frame", async () => {
    const audioChunk = new Uint8Array(3200);
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.transcript === "Hello world.") {
          socket.send(JSON.stringify({
            type: "chunk",
            context_id: msg.context_id,
            data: Buffer.from(audioChunk).toString("base64"),
            done: false,
            status_code: 206,
          }));
          socket.send(JSON.stringify({
            type: "timestamps",
            context_id: msg.context_id,
            word_timestamps: {
              words: ["Hello", "world."],
              start: [0.0, 0.5],
              end: [0.4, 0.9],
            },
          }));
        }
        if (msg.continue === false) {
          socket.send(JSON.stringify({ type: "done", context_id: msg.context_id, done: true, status_code: 200 }));
        }
      });
    });

    const bus = new PipelineBusImpl();
    const started = startBus(bus);
    const plugin = new CartesiaTTSPlugin();
    const wordTsPackets: TextToSpeechWordTimestampsPacket[] = [];
    bus.on("tts.word_timestamps", (pkt) => {
      wordTsPackets.push(pkt as TextToSpeechWordTimestampsPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-cartesia-key",
      endpoint_url: endpointUrl,
      voice_id: "voice-test",
      model_id: "sonic-test",
      sample_rate: 16000,
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-ts", timestampMs: Date.now(), text: "Hello world." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-ts", timestampMs: Date.now(), text: "Hello world." });
    await waitForCondition(() => wordTsPackets.length >= 1);

    expect(wordTsPackets[0]!.words).toEqual([
      { word: "Hello",  startMs: 0,   endMs: 400 },
      { word: "world.", startMs: 500, endMs: 900 },
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

});
