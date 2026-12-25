import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import { attributionKey } from "@kuralle-syrinx/tts-core";

import { CartesiaTTSPlugin, CartesiaWireProtocol } from "./index.js";

type JsonMessage = Record<string, unknown>;
type Respond = (message: JsonMessage, send: (frame: JsonMessage) => void, socket: WebSocket) => void;

const PCM = [1, 2, 3, 4];

async function createProviderServer(respond: Respond) {
  const server = await new Promise<WebSocketServer>((resolve) => {
    const next: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(next));
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  );
  const urls: string[] = [];
  const apiKeys: unknown[] = [];
  const received: JsonMessage[] = [];
  server.on("connection", (socket, request) => {
    urls.push(request.url ?? "");
    apiKeys.push(request.headers["x-api-key"]);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as JsonMessage;
      received.push(message);
      const send = (frame: JsonMessage): void => socket.send(JSON.stringify({ context_id: message["context_id"], ...frame }));
      respond(message, send, socket);
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return { endpointUrl: `ws://127.0.0.1:${address.port}/tts/websocket`, urls, apiKeys, received };
}

async function startTts(respond: Respond, config: Record<string, unknown> = {}) {
  const server = await createProviderServer(respond);
  const bus = new PipelineBusImpl();
  const started = bus.start();
  const plugin = new CartesiaTTSPlugin();
  onTestFinished(async () => {
    await plugin.close();
    bus.stop();
    await started;
  });
  const packets = {
    audio: collectPackets(bus, "tts.audio"),
    ends: collectPackets(bus, "tts.end"),
    errors: collectPackets(bus, "tts.error"),
    usage: collectPackets(bus, "usage.recorded"),
    wordTimestamps: collectPackets(bus, "tts.word_timestamps"),
  };
  await plugin.initialize(bus, {
    api_key: "test-cartesia-key",
    endpoint_url: server.endpointUrl,
    voice_id: "voice-test",
    model_id: "sonic-test",
    ...config,
  });
  const speak = (contextId: string, text = "Hello there."): void => pushPacket(bus, "tts.text", contextId, { text });
  const finish = (contextId: string, text = "Hello there."): void => pushPacket(bus, "tts.done", contextId, { text });
  return { ...packets, ...server, bus, plugin, speak, finish };
}

function chunk(data: readonly number[] | string): JsonMessage {
  const encoded = typeof data === "string" ? data : Buffer.from(data).toString("base64");
  return { type: "chunk", data: encoded, done: false, status_code: 206 };
}

const DONE: JsonMessage = { type: "done", done: true, status_code: 200 };

const synthesize: Respond = (message, send) => send(message["continue"] === false ? DONE : chunk(PCM));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for Cartesia test condition");
}

describe("CartesiaTTSPlugin", () => {
  it.each([
    ["pcm_mulaw", "mulaw"],
    ["pcm_alaw", "alaw"],
  ] as const)("declares %s output as %s and forwards odd-length frames untouched", async (wire, encoding) => {
    const { plugin, audio, received, speak } = await startTts(
      (_message, send) => send(chunk([1, 2, 3])),
      { output_encoding: wire, sample_rate: 8000 },
    );
    expect(plugin.audioCapabilities).toEqual({
      supportedOutputFormats: [{ encoding, sampleRateHz: 8000, channels: 1 }],
    });
    speak("turn-g711");
    await waitUntil(() => audio.length === 1);
    expect(audio[0]).toMatchObject({ encoding, sampleRateHz: 8000 });
    expect(Array.from(audio[0]!.audio)).toEqual([1, 2, 3]);
    expect(received[0]?.["output_format"]).toEqual({ container: "raw", encoding: wire, sample_rate: 8000 });
  });

  it("refuses an output encoding the media plane cannot carry", async () => {
    await expect(
      new CartesiaTTSPlugin().initialize(new PipelineBusImpl(), { api_key: "test", output_encoding: "pcm_f32le" }),
    ).rejects.toThrow(/must be pcm_s16le, pcm_mulaw or pcm_alaw, got pcm_f32le/);
  });

  it("streams default-format text over one authenticated websocket, keeps the key out of the URL and bills", async () => {
    const { urls, apiKeys, received, audio, ends, usage, speak, finish } = await startTts(synthesize, {
      sample_rate: 16000,
    });
    speak("turn-1");
    finish("turn-1");
    await waitUntil(() => received.length >= 2 && audio.length >= 1 && ends.length >= 1 && usage.length >= 1);

    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("cartesia_version=");
    expect(urls[0]).not.toContain("test-cartesia-key");
    expect(apiKeys).toEqual(["test-cartesia-key"]);
    expect(received).toEqual([
      expect.objectContaining({
        context_id: "turn-1",
        continue: true,
        transcript: "Hello there.",
        add_timestamps: true,
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 16000 },
      }),
      expect.objectContaining({ context_id: "turn-1", continue: false, flush: true, transcript: "" }),
    ]);
    expect(audio).toEqual([expect.objectContaining({ contextId: "turn-1", audio: new Uint8Array(PCM) })]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-1" })]);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-1",
        stage: "tts",
        provider: "cartesia",
        model: "sonic-test",
        characters: "Hello there.".length,
      }),
    ]);
  });

  it("cancels the active context on interruption and drops its late audio and done frames", async () => {
    const { bus, received, audio, ends, speak } = await startTts((message, send) => {
      if (message["cancel"] !== true) return;
      send({ data: Buffer.from([9, 8, 7, 6]).toString("base64") });
      send({ done: true });
    });
    speak("turn-interrupt");
    await delay(20);
    pushPacket(bus, "interrupt.tts", "turn-interrupt");
    await delay(50);

    expect(received).toEqual([
      expect.objectContaining({ context_id: "turn-interrupt", continue: true }),
      { context_id: "turn-interrupt", cancel: true },
    ]);
    expect(audio).toEqual([]);
    expect(ends).toEqual([]);
  });

  it("emits tts.end when Cartesia streams audio but never acknowledges flush", async () => {
    const { ends, speak, finish } = await startTts(
      (message, send) => {
        if (message["continue"] !== false) send(chunk(PCM));
      },
      { finish_timeout_ms: 20 },
    );
    speak("turn-timeout-end");
    finish("turn-timeout-end");
    await waitUntil(() => ends.length >= 1);

    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-timeout-end" })]);
  });

  it.each([
    [
      "title and message fields",
      { title: "Invalid model", message: "The model is not valid.", error_code: "model_not_found" },
      "Invalid model",
    ],
    [
      "error field",
      { error: "Model sunsetted: The requested model has been sunsetted and is no longer available." },
      "Model sunsetted",
    ],
  ])("emits a typed TTS error from the provider's %s and closes the context", async (_name, fields, text) => {
    const { errors, ends, speak } = await startTts((_message, send) =>
      send({ type: "error", done: true, status_code: 400, ...fields }),
    );
    speak("turn-error");
    await delay(40);

    expect(errors).toEqual([
      expect.objectContaining({ kind: "tts.error", contextId: "turn-error", component: "tts" }),
    ]);
    expect(errors[0]!.cause.message).toContain(text);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-error" })]);
  });

  it("turns malformed provider messages into TTS errors instead of throwing from the websocket listener", async () => {
    const { errors, speak } = await startTts((_message, _send, socket) => socket.send("{not-json"));
    speak("turn-malformed");
    await delay(40);

    expect(errors).toEqual([
      expect.objectContaining({ kind: "tts.error", contextId: "turn-malformed", component: "tts" }),
    ]);
  });

  it("rejects malformed Cartesia audio payloads before playback", async () => {
    const { audio, errors, ends, speak, finish } = await startTts((_message, send) => send(chunk("not-base64")));
    speak("turn-malformed-audio");
    await waitUntil(() => errors.length > 0);
    finish("turn-malformed-audio");
    await waitUntil(() => ends.length > 0);

    expect(audio).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-malformed-audio",
        component: "tts",
        cause: expect.objectContaining({ message: "Cartesia TTS provider audio data must be valid base64" }),
      }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-malformed-audio" })]);
  });

  it("emits tts.error for odd-length PCM16 provider audio without throwing into the bus pump", async () => {
    const { audio, errors, speak } = await startTts((_message, send) => send(chunk([1, 2, 3])));
    speak("turn-odd-pcm");
    await waitUntil(() => errors.length > 0);

    expect(audio).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-odd-pcm",
        component: "tts",
        cause: expect.objectContaining({ message: expect.stringMatching(/even number of bytes/i) }),
      }),
    ]);
  });

  it("ignores the empty-data flush_done acknowledgement instead of treating it as malformed audio", async () => {
    const { audio, errors, ends, speak, finish } = await startTts((message, send) => {
      if (message["continue"] === false) {
        send({ type: "flush_done", data: "", done: false, status_code: 206, flush_done: true });
        send(DONE);
        return;
      }
      send(chunk(PCM));
    });
    speak("turn-flush");
    finish("turn-flush");
    await waitUntil(() => ends.length >= 1);

    expect(errors).toEqual([]);
    expect(audio).toEqual([expect.objectContaining({ contextId: "turn-flush", audio: new Uint8Array(PCM) })]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-flush" })]);
  });

  it("fails active contexts when the Cartesia websocket closes before provider done", async () => {
    const { errors, speak } = await startTts((_message, _send, socket) => socket.close(1011, "provider restart"));
    speak("turn-close");
    await delay(60);

    expect(errors).toContainEqual(expect.objectContaining({
      kind: "tts.error",
      contextId: "turn-close",
      component: "tts",
      cause: expect.objectContaining({ message: expect.stringContaining("WebSocket closed unexpectedly") }),
    }));
  });

  it("honors add_timestamps, output encoding/container overrides, and generation_config passthrough", () => {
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
        output_format: { container: "raw", encoding: "pcm_f32le", sample_rate: 16000 },
      }),
    ]);
  });

  it("emits tts.word_timestamps from Cartesia's real top-level parallel-array timestamp frame", async () => {
    const { wordTimestamps, speak, finish } = await startTts(
      (message, send) => {
        if (message["continue"] === false) {
          send(DONE);
          return;
        }
        send(chunk(Array.from({ length: 3200 }, () => 0)));
        send({
          type: "timestamps",
          word_timestamps: { words: ["Hello", "world."], start: [0.0, 0.5], end: [0.4, 0.9] },
        });
      },
      { sample_rate: 16000 },
    );
    speak("turn-ts", "Hello world.");
    finish("turn-ts");
    await waitUntil(() => wordTimestamps.length >= 1);

    expect(wordTimestamps[0]!.words).toEqual([
      { word: "Hello", startMs: 0, endMs: 400 },
      { word: "world.", startMs: 500, endMs: 900 },
    ]);
  });
});
