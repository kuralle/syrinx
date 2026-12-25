import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import { GoogleSTTPlugin } from "./index.js";

async function createLocalServer(onConnection: (socket: WebSocket) => void): Promise<string> {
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
  server.on("connection", onConnection);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return `ws://127.0.0.1:${address.port}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function result(transcript: string, confidence: number, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ results: [{ isFinal: true, alternatives: [{ transcript, confidence }], ...fields }] });
}

function replyOnce(...frames: string[]): (socket: WebSocket) => void {
  return (socket) =>
    socket.once("message", () => {
      for (const frame of frames) socket.send(frame);
    });
}

async function startStt(onConnection: (socket: WebSocket) => void, config: Record<string, unknown> = {}) {
  const endpointUrl = await createLocalServer(onConnection);
  const bus = new PipelineBusImpl();
  const started = bus.start();
  const plugin = new GoogleSTTPlugin();
  onTestFinished(async () => {
    await plugin.close();
    bus.stop();
    await started;
  });
  const packets = {
    interims: collectPackets(bus, "stt.interim"),
    finals: collectPackets(bus, "stt.result"),
    eos: collectPackets(bus, "eos.turn_complete"),
    usage: collectPackets(bus, "usage.recorded"),
    errors: collectPackets(bus, "stt.error"),
  };
  await plugin.initialize(bus, {
    api_key: "test",
    project_id: "test-project",
    endpoint_url: endpointUrl,
    ...config,
  });
  const sendAudio = (contextId: string, audio: Uint8Array): void => pushPacket(bus, "stt.audio", contextId, { audio });
  return { ...packets, sendAudio };
}

describe("GoogleSTTPlugin", () => {
  it("pushes interim and final packets from Google streaming responses", async () => {
    const { interims, finals, sendAudio } = await startStt(
      replyOnce(result("hello", 0.7, { isFinal: false }), result("hello world", 0.95)),
    );
    sendAudio("turn-1", new Uint8Array([1, 2, 3, 4]));
    await delay(30);

    expect(interims).toEqual([
      expect.objectContaining({ kind: "stt.interim", contextId: "turn-1", text: "hello" }),
    ]);
    expect(finals).toEqual([
      expect.objectContaining({
        kind: "stt.result",
        contextId: "turn-1",
        text: "hello world",
        confidence: 0.95,
        language: "en-US",
      }),
    ]);
  });

  it("reconnects after a recoverable socket close before sending later audio", async () => {
    let connections = 0;
    const receivedFrames: Array<{ connection: number; kind: "config" | "audio"; payload: unknown }> = [];
    const { sendAudio } = await startStt(
      (socket) => {
        connections++;
        const connection = connections;
        if (connection === 1) {
          socket.close();
          return;
        }
        socket.on("message", (data, isBinary) => {
          receivedFrames.push(
            isBinary
              ? { connection, kind: "audio", payload: Buffer.from(data as Buffer) }
              : { connection, kind: "config", payload: JSON.parse(data.toString()) },
          );
        });
      },
      { retry_base_delay_ms: 1, retry_max_delay_ms: 1 },
    );
    await delay(30);
    sendAudio("turn-1", new Uint8Array([9, 8, 7, 6]));
    await delay(50);

    expect(connections).toBeGreaterThanOrEqual(2);
    expect(receivedFrames).toEqual([
      expect.objectContaining({ connection: 2, kind: "config" }),
      expect.objectContaining({ connection: 2, kind: "audio", payload: Buffer.from([9, 8, 7, 6]) }),
    ]);
  });

  it.each([
    ["from tracked audio bytes on final", {}, {}, 0.02],
    ["from resultEndOffset when present", { resultEndOffset: "1.250s" }, {}, 1.25],
    ["even when emit_eos_on_final is false", {}, { emit_eos_on_final: false }, 0.02],
  ])("emits usage.recorded with stage stt %s", async (_name, fields, config, audioSeconds) => {
    const { usage, sendAudio } = await startStt(replyOnce(result("hello world", 0.95, fields)), {
      sample_rate: 16000,
      model: "latest_long",
      ...config,
    });
    sendAudio("turn-usage", new Uint8Array(640));
    await delay(40);

    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-usage",
        stage: "stt",
        provider: "google",
        model: "latest_long",
        audioSeconds,
      }),
    ]);
  });

  it("suppresses EOS when Smart Turn ownership disables provider finalization", async () => {
    const { finals, eos, sendAudio } = await startStt(replyOnce(result("hello world", 0.95)), {
      emit_eos_on_final: false,
    });
    sendAudio("turn-no-eos", new Uint8Array([1, 2, 3, 4]));
    await delay(30);

    expect(finals).toHaveLength(1);
    expect(eos).toEqual([]);
  });

  it("emits stt.error for odd-length PCM16 without throwing into the bus pump", async () => {
    const receivedAudio: Buffer[] = [];
    const { errors, sendAudio } = await startStt((socket) => {
      socket.on("message", (data, isBinary) => {
        if (isBinary) receivedAudio.push(data as Buffer);
      });
    });
    sendAudio("turn-bad", new Uint8Array([1, 2, 3]));
    await delay(30);

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "stt.error",
        contextId: "turn-bad",
        component: "stt",
        cause: expect.objectContaining({ message: expect.stringMatching(/even number of bytes/i) }),
      }),
    ]);
    expect(receivedAudio).toEqual([]);
  });

  it.each([
    [
      "defaults",
      {},
      {
        recognizer: "projects/test-project/locations/global/recognizers/_",
        streamingConfig: {
          config: {
            explicitDecodingConfig: { encoding: "LINEAR16", sampleRateHertz: 16000, audioChannelCount: 1 },
            languageCodes: ["en-US"],
            model: "latest_long",
            features: { enableAutomaticPunctuation: true, enableWordConfidence: true },
          },
          streamingFeatures: { interimResults: true },
        },
      },
    ],
    [
      "overrides and feature passthrough",
      {
        project_id: "my-proj",
        location: "us-central1",
        recognizer: "phone",
        model: "chirp_2",
        language: "es-ES",
        language_codes: ["es-ES", "en-US"],
        sample_rate: 8000,
        encoding: "MULAW",
        channels: 1,
        enable_automatic_punctuation: false,
        enable_word_confidence: false,
        interim_results: false,
        recognition_features: { profanityFilter: true, enableWordTimeOffsets: true },
        streaming_features: { enableVoiceActivityEvents: true },
      },
      {
        recognizer: "projects/my-proj/locations/us-central1/recognizers/phone",
        streamingConfig: {
          config: {
            explicitDecodingConfig: { encoding: "MULAW", sampleRateHertz: 8000, audioChannelCount: 1 },
            languageCodes: ["es-ES", "en-US"],
            model: "chirp_2",
            features: {
              enableAutomaticPunctuation: false,
              enableWordConfidence: false,
              profanityFilter: true,
              enableWordTimeOffsets: true,
            },
          },
          streamingFeatures: { interimResults: false, enableVoiceActivityEvents: true },
        },
      },
    ],
  ])("sends the recognition config: %s", async (_name, config, expected) => {
    const configs: unknown[] = [];
    await startStt((socket) => {
      socket.on("message", (data, isBinary) => {
        if (!isBinary) configs.push(JSON.parse(data.toString()));
      });
    }, config);
    await delay(20);

    expect(configs[0]).toEqual(expected);
  });
});
