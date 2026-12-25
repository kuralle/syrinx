import { afterEach, describe, expect, it, vi } from "vitest";
import * as voice from "@kuralle-syrinx/core";
import { WebSocketServer, type WebSocket } from "ws";
import type { ManagedSocket, SocketData, SocketFactory } from "@kuralle-syrinx/ws";
import {
  PipelineBusImpl,
  Route,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TtsErrorPacket,
  type UsageRecordedPacket,
} from "@kuralle-syrinx/core";

import { DeepgramTTSPlugin } from "./tts.js";

class FakeSocket implements ManagedSocket {
  isOpen = false;
  sent: SocketData[] = [];
  private openHandler: (() => void) | null = null;
  private messageHandler: ((data: SocketData, isBinary: boolean) => void) | null = null;

  send(data: SocketData): void {
    if (!this.isOpen) throw new Error("WebSocket is not open");
    this.sent.push(data);
  }
  keepAlivePing(): void {}
  async verify(): Promise<boolean> {
    return this.isOpen;
  }
  dispose(): void {
    this.isOpen = false;
  }
  onOpen(handler: () => void): void {
    this.openHandler = handler;
  }
  onMessage(handler: (data: SocketData, isBinary: boolean) => void): void {
    this.messageHandler = handler;
  }
  onClose(): void {}
  onError(): void {}
  openNow(): void {
    this.isOpen = true;
    this.openHandler?.();
  }
  receive(data: SocketData, isBinary = false): void {
    this.messageHandler?.(data, isBinary);
  }
}

function makeDeepgramTtsFakeFactory(
  onOutbound: (msg: Record<string, unknown>, socket: FakeSocket) => void,
): SocketFactory {
  return () => {
    const socket = new FakeSocket();
    const baseSend = socket.send.bind(socket);
    socket.send = (data: SocketData) => {
      baseSend(data);
      if (typeof data === "string") {
        onOutbound(JSON.parse(data) as Record<string, unknown>, socket);
      }
    };
    setTimeout(() => socket.openNow(), 0);
    return socket;
  };
}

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

async function createLocalServer(
  onConnection: (socket: WebSocket, requestUrl: string, authHeader: string) => void,
): Promise<string> {
  const server = await new Promise<WebSocketServer>((resolve) => {
    let next: WebSocketServer;
    next = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(next));
  });
  servers.push(server);
  server.on("connection", (socket, request) => {
    const header = request.headers["authorization"];
    onConnection(socket, request.url ?? "", Array.isArray(header) ? header[0] ?? "" : header ?? "");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return `ws://127.0.0.1:${address.port}/v1/speak`;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for Deepgram test condition");
}

describe("DeepgramTTSPlugin", () => {
  it("streams sentences as Speak messages and ends the turn on Flushed", async () => {
    const received: Array<Record<string, unknown>> = [];
    const endpointUrl = await createLocalServer((socket, requestUrl, authHeader) => {
      expect(requestUrl).toContain("model=aura-2-thalia-en");
      expect(requestUrl).toContain("encoding=linear16");
      expect(requestUrl).toContain("container=none");
      expect(authHeader).toBe("Token test-deepgram-key");
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        received.push(msg);
        if (msg["type"] === "Speak") {
          socket.send(Buffer.from([1, 2, 3, 4]), { binary: true });
        }
        if (msg["type"] === "Flush") {
          socket.send(JSON.stringify({ type: "Flushed", sequence_id: 0 }));
        }
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.audio", (pkt) => { audio.push(pkt as TextToSpeechAudioPacket); });
    bus.on("tts.end", (pkt) => { ends.push(pkt as TextToSpeechEndPacket); });

    await plugin.initialize(bus, {
      api_key: "test-deepgram-key",
      endpoint_url: endpointUrl,
      sample_rate: 24000,
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-1", timestampMs: Date.now(), text: "Hello there." });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-1", timestampMs: Date.now(), text: "Second sentence." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-1", timestampMs: Date.now() });
    await waitForCondition(() => ends.length >= 1 && audio.length >= 2);

    expect(received).toEqual([
      expect.objectContaining({ type: "Speak", text: "Hello there." }),
      expect.objectContaining({ type: "Speak", text: "Second sentence." }),
      expect.objectContaining({ type: "Flush" }),
    ]);
    expect(audio.every((a) => a.contextId === "turn-1" && a.sampleRateHz === 24000)).toBe(true);
    expect(audio[0]!.audio).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-1" })]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits usage.recorded with stage tts and characters equal to synthesized text length", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg["type"] === "Speak") {
          socket.send(Buffer.from([1, 2, 3, 4]), { binary: true });
        }
        if (msg["type"] === "Flush") {
          socket.send(JSON.stringify({ type: "Flushed", sequence_id: 0 }));
        }
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const ends: TextToSpeechEndPacket[] = [];
    const usage: UsageRecordedPacket[] = [];
    bus.on("tts.end", (pkt) => { ends.push(pkt as TextToSpeechEndPacket); });
    bus.on("usage.recorded", (pkt) => { usage.push(pkt as UsageRecordedPacket); });

    const textA = "Hello there.";
    const textB = "Second sentence.";
    await plugin.initialize(bus, {
      api_key: "test-deepgram-key",
      endpoint_url: endpointUrl,
      sample_rate: 24000,
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-usage", timestampMs: Date.now(), text: textA });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-usage", timestampMs: Date.now(), text: textB });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-usage", timestampMs: Date.now() });
    await waitForCondition(() => ends.length >= 1 && usage.length >= 1);

    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-usage",
        stage: "tts",
        provider: "deepgram",
        model: "aura-2-thalia-en",
        characters: textA.length + textB.length,
      }),
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits tts.end when Deepgram streams audio but never acknowledges Flush", async () => {
    const received: Array<Record<string, unknown>> = [];
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        received.push(msg);
        if (msg["type"] === "Speak") socket.send(Buffer.from([5, 6, 7, 8]), { binary: true });
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    const metrics: Array<{ name?: string; value?: string; contextId?: string }> = [];
    bus.on("tts.audio", (pkt) => { audio.push(pkt as TextToSpeechAudioPacket); });
    bus.on("tts.end", (pkt) => { ends.push(pkt as TextToSpeechEndPacket); });
    bus.on("metric.conversation", (pkt) => {
      const metric = pkt as { name?: string; value?: string; contextId?: string };
      metrics.push(metric);
    });

    await plugin.initialize(bus, {
      api_key: "test-deepgram-key",
      endpoint_url: endpointUrl,
      finish_timeout_ms: 20,
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-timeout", timestampMs: Date.now(), text: "Finish me." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-timeout", timestampMs: Date.now() });
    await waitForCondition(() => ends.length >= 1);

    expect(received).toEqual([
      expect.objectContaining({ type: "Speak", text: "Finish me." }),
      expect.objectContaining({ type: "Flush" }),
    ]);
    expect(audio).toEqual([
      expect.objectContaining({
        contextId: "turn-timeout",
        audio: new Uint8Array([5, 6, 7, 8]),
      }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-timeout" })]);
    expect(metrics).toContainEqual(expect.objectContaining({
      contextId: "turn-timeout",
      name: "tts.deepgram.finish_timeout",
      value: "20",
    }));

    await plugin.close();
    bus.stop();
    await started;
  });

  it("sends Clear and drops further audio on interruption", async () => {
    const received: Array<Record<string, unknown>> = [];
    let socketRef: WebSocket | null = null;
    const endpointUrl = await createLocalServer((socket) => {
      socketRef = socket;
      socket.on("message", (data) => {
        received.push(JSON.parse(data.toString()) as Record<string, unknown>);
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    bus.on("tts.audio", (pkt) => { audio.push(pkt as TextToSpeechAudioPacket); });

    await plugin.initialize(bus, { api_key: "test-deepgram-key", endpoint_url: endpointUrl });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-x", timestampMs: Date.now(), text: "Interrupt me." });
    await waitForCondition(() => received.some((m) => m["type"] === "Speak"));
    bus.push(Route.Critical, { kind: "interrupt.tts", contextId: "turn-x", timestampMs: Date.now() });
    await waitForCondition(() => received.some((m) => m["type"] === "Clear"));

    socketRef!.send(Buffer.from([9, 9]), { binary: true });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(received).toEqual([
      expect.objectContaining({ type: "Speak", text: "Interrupt me." }),
      expect.objectContaining({ type: "Clear" }),
    ]);
    expect(audio).toEqual([]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("drops the interrupted turn's trailing PCM instead of misattributing it to the next turn", async () => {
    const received: Array<Record<string, unknown>> = [];
    let socketRef: WebSocket | null = null;
    const endpointUrl = await createLocalServer((socket) => {
      socketRef = socket;
      socket.on("message", (data) => {
        received.push(JSON.parse(data.toString()) as Record<string, unknown>);
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    bus.on("tts.audio", (pkt) => { audio.push(pkt as TextToSpeechAudioPacket); });

    await plugin.initialize(bus, { api_key: "test-deepgram-key", endpoint_url: endpointUrl });

    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-1", timestampMs: Date.now(), text: "First turn." });
    await waitForCondition(() => received.some((m) => m["type"] === "Speak"));
    bus.push(Route.Critical, { kind: "interrupt.tts", contextId: "turn-1", timestampMs: Date.now() });
    await waitForCondition(() => received.some((m) => m["type"] === "Clear"));

    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-2", timestampMs: Date.now(), text: "Second turn." });
    await waitForCondition(() => received.filter((m) => m["type"] === "Speak").length >= 2);

    socketRef!.send(Buffer.from([9, 9]), { binary: true });
    await new Promise((resolve) => setTimeout(resolve, 20));

    socketRef!.send(JSON.stringify({ type: "Cleared" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    socketRef!.send(Buffer.from([2, 2]), { binary: true });
    await waitForCondition(() => audio.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(audio).toEqual([
      expect.objectContaining({ contextId: "turn-2", audio: new Uint8Array([2, 2]) }),
    ]);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits a typed TTS error when Deepgram returns an Error frame", async () => {
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg["type"] === "Speak") {
          socket.send(JSON.stringify({ type: "Error", description: "model not found" }));
        }
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.error", (pkt) => { errors.push(pkt as TtsErrorPacket); });

    await plugin.initialize(bus, { api_key: "test-deepgram-key", endpoint_url: endpointUrl });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-err", timestampMs: Date.now(), text: "Fail please." });
    await waitForCondition(() => errors.length > 0);

    expect(errors[0]).toEqual(
      expect.objectContaining({ kind: "tts.error", contextId: "turn-err", component: "tts" }),
    );
    expect(errors[0]!.cause.message).toContain("model not found");

    await plugin.close();
    bus.stop();
    await started;
  });

  it("realigns PCM split across binary frame boundaries", async () => {
    const socketFactory = makeDeepgramTtsFakeFactory((msg, socket) => {
      if (msg["type"] === "Speak") {
        socket.receive(new Uint8Array([0x11, 0x22, 0x33]), true);
        socket.receive(new Uint8Array([0x44]), true);
      }
      if (msg["type"] === "Flush") {
        socket.receive(JSON.stringify({ type: "Flushed", sequence_id: 0 }), false);
      }
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin(socketFactory);
    const audio: TextToSpeechAudioPacket[] = [];
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.audio", (pkt) => { audio.push(pkt as TextToSpeechAudioPacket); });
    bus.on("tts.end", (pkt) => { ends.push(pkt as TextToSpeechEndPacket); });

    await plugin.initialize(bus, {
      api_key: "test-deepgram-key",
      endpoint_url: "ws://fake.test/v1/speak",
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-a", timestampMs: Date.now(), text: "Align me." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-a", timestampMs: Date.now() });
    await waitForCondition(() => ends.length >= 1);

    const allBytes = Buffer.concat(audio.map((a) => Buffer.from(a.audio)));
    expect(allBytes).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44]));
    expect(audio.every((a) => a.audio.byteLength % 2 === 0)).toBe(true);

    await plugin.close();
    bus.stop();
    await started;
  });

  it("honors encoding and container overrides on the speak websocket URL", async () => {
    let requestUrl = "";
    const endpointUrl = await createLocalServer((socket, url) => {
      requestUrl = url;
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg["type"] === "Speak") {
          socket.send(Buffer.from([1, 2, 3, 4]), { binary: true });
        }
        if (msg["type"] === "Flush") {
          socket.send(JSON.stringify({ type: "Flushed", sequence_id: 0 }));
        }
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const ends: TextToSpeechEndPacket[] = [];
    bus.on("tts.end", (pkt) => {
      ends.push(pkt as TextToSpeechEndPacket);
    });

    await plugin.initialize(bus, {
      api_key: "test-deepgram-key",
      endpoint_url: endpointUrl,
      model: "aura-2-asteria-en",
      encoding: "mulaw",
      container: "none",
      sample_rate: 8000,
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-cfg", timestampMs: Date.now(), text: "Hello." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-cfg", timestampMs: Date.now() });
    await waitForCondition(() => ends.length >= 1 || requestUrl.length > 0);

    expect(requestUrl).toContain("model=aura-2-asteria-en");
    expect(requestUrl).toContain("encoding=mulaw");
    expect(requestUrl).toContain("container=none");
    expect(requestUrl).toContain("sample_rate=8000");

    await plugin.close();
    bus.stop();
    await started;
  });

  it.each(["mulaw", "alaw"] as const)("declares %s output and forwards odd-length frames untouched", async (encoding) => {
    const socketFactory = makeDeepgramTtsFakeFactory((msg, socket) => {
      if (msg["type"] !== "Speak") return;
      socket.receive(new Uint8Array([1, 2, 3]), true);
      socket.receive(new Uint8Array([4, 5]), true);
    });
    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin(socketFactory);
    const audio: TextToSpeechAudioPacket[] = [];
    bus.on("tts.audio", (pkt) => {
      audio.push(pkt as TextToSpeechAudioPacket);
    });
    await plugin.initialize(bus, { api_key: "test", encoding, sample_rate: 8000 });
    expect(plugin.audioCapabilities).toEqual({
      supportedOutputFormats: [{ encoding, sampleRateHz: 8000, channels: 1 }],
    });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-g711", timestampMs: Date.now(), text: "Hi." });
    await waitForCondition(() => audio.length === 2);
    expect(audio.map((pkt) => Array.from(pkt.audio))).toEqual([[1, 2, 3], [4, 5]]);
    expect(audio[0]).toMatchObject({ encoding, sampleRateHz: 8000 });
    await plugin.close();
    bus.stop();
    await started;
  });

  it("emits tts.error when received PCM fails structural validation", async () => {
    const payloadSpy = vi.spyOn(voice, "assertAudioPayload").mockImplementationOnce(() => {
      throw new Error("PCM16 payload must contain an even number of bytes");
    });
    const endpointUrl = await createLocalServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg["type"] === "Speak") {
          socket.send(Buffer.from([1, 2, 3, 4]), { binary: true });
        }
        if (msg["type"] === "Flush") {
          socket.send(JSON.stringify({ type: "Flushed", sequence_id: 0 }));
        }
      });
    });

    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin();
    const audio: TextToSpeechAudioPacket[] = [];
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.audio", (pkt) => { audio.push(pkt as TextToSpeechAudioPacket); });
    bus.on("tts.error", (pkt) => { errors.push(pkt as TtsErrorPacket); });

    await plugin.initialize(bus, { api_key: "test-deepgram-key", endpoint_url: endpointUrl });
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-bad", timestampMs: Date.now(), text: "Bad framing." });
    await waitForCondition(() => errors.length > 0);

    expect(audio).toEqual([]);
    expect(errors[0]).toEqual(
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-bad",
        component: "tts",
        cause: expect.objectContaining({
          message: "PCM16 payload must contain an even number of bytes",
        }),
      }),
    );
    payloadSpy.mockRestore();

    await plugin.close();
    bus.stop();
    await started;
  });
});

describe("DeepgramTTSPlugin while the provider socket is reconnecting", () => {
  class ReconnectingSocket extends FakeSocket {
    private closeListener: ((code: number, reason: string) => void) | null = null;
    override onClose(listener?: (code: number, reason: string) => void): void {
      this.closeListener = listener ?? null;
    }
    drop(): void {
      this.isOpen = false;
      this.closeListener?.(1006, "dropped");
    }
  }

  it("keeps the bus moving, handles interrupt.tts at once and never sends the cancelled Speak", async () => {
    const sockets: ReconnectingSocket[] = [];
    const bus = new PipelineBusImpl();
    const started = bus.start();
    const plugin = new DeepgramTTSPlugin(() => {
      const socket = new ReconnectingSocket();
      sockets.push(socket);
      if (sockets.length === 1) setTimeout(() => socket.openNow(), 0);
      return socket;
    });
    const seen: string[] = [];
    const errors: TtsErrorPacket[] = [];
    bus.on("tts.error", (pkt) => {
      errors.push(pkt);
    });
    await plugin.initialize(bus, { api_key: "k", finish_timeout_ms: 0 });
    bus.on("interrupt.tts", () => {
      seen.push("interrupt.tts");
    });
    bus.on("user.input", () => {
      seen.push("user.input");
    });

    sockets[0]!.drop();
    bus.push(Route.Main, { kind: "tts.text", contextId: "turn-1", timestampMs: 0, text: "Never spoken." });
    bus.push(Route.Main, { kind: "tts.done", contextId: "turn-1", timestampMs: 0 });
    bus.push(Route.Main, { kind: "user.input", contextId: "turn-2", timestampMs: 0, text: "next" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual(["user.input"]);

    bus.push(Route.Critical, { kind: "interrupt.tts", contextId: "turn-1", timestampMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual(["user.input", "interrupt.tts"]);

    await waitForCondition(() => sockets.length === 2);
    sockets[1]!.openNow();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(sockets[1]!.sent).toEqual([JSON.stringify({ type: "Clear" })]);
    expect(errors.filter((e) => e.contextId === "turn-1")).toEqual([]);

    await plugin.close();
    bus.stop();
    await started;
  });
});
