import { describe, expect, it, vi } from "vitest";
import * as voice from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import type { ManagedSocket, SocketData, SocketFactory } from "@kuralle-syrinx/ws";

import {
  createProviderServer,
  delay,
  startBus,
  waitUntil,
  type JsonMessage,
  type ProviderScript,
} from "./test-helpers.js";
import { DeepgramTTSPlugin } from "./tts.js";

const FLUSHED = JSON.stringify({ type: "Flushed", sequence_id: 0 });

class FakeSocket implements ManagedSocket {
  isOpen = false;
  sent: SocketData[] = [];
  onSend: (message: JsonMessage) => void = () => {};
  private openHandler: () => void = () => {};
  private messageHandler: (data: SocketData, isBinary: boolean) => void = () => {};
  private closeHandler: (code: number, reason: string) => void = () => {};

  send(data: SocketData): void {
    if (!this.isOpen) throw new Error("WebSocket is not open");
    this.sent.push(data);
    this.onSend(JSON.parse(data as string) as JsonMessage);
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
  onClose(handler: (code: number, reason: string) => void): void {
    this.closeHandler = handler;
  }
  onError(): void {}
  openNow(): void {
    this.isOpen = true;
    this.openHandler();
  }
  receive(data: SocketData, isBinary = false): void {
    this.messageHandler(data, isBinary);
  }
  drop(): void {
    this.isOpen = false;
    this.closeHandler(1006, "dropped");
  }
}

function fakeFactory(respond: (message: JsonMessage, socket: FakeSocket) => void): SocketFactory {
  return () => {
    const socket = new FakeSocket();
    socket.onSend = (message) => respond(message, socket);
    setTimeout(() => socket.openNow(), 0);
    return socket;
  };
}

function speakReply(pcm: number[], flushReply?: string): ProviderScript {
  return {
    control: (socket, message) => {
      if (message["type"] === "Speak") socket.send(Buffer.from(pcm), { binary: true });
      if (message["type"] === "Flush" && flushReply) socket.send(flushReply);
    },
  };
}

async function startTts(config: Record<string, unknown>, socketFactory?: SocketFactory) {
  const plugin = new DeepgramTTSPlugin(socketFactory);
  const { bus } = startBus(plugin);
  const packets = {
    audio: collectPackets(bus, "tts.audio"),
    ends: collectPackets(bus, "tts.end"),
    errors: collectPackets(bus, "tts.error"),
    usage: collectPackets(bus, "usage.recorded"),
    metrics: collectPackets(bus, "metric.conversation"),
  };
  await plugin.initialize(bus, { api_key: "test-deepgram-key", ...config });
  const speak = (contextId: string, text: string): void => pushPacket(bus, "tts.text", contextId, { text });
  return { ...packets, bus, plugin, speak };
}

async function startServedTts(script: ProviderScript = {}, config: Record<string, unknown> = {}) {
  const server = await createProviderServer("/v1/speak", script);
  const sentCount = (type: string): number => server.control.filter((message) => message["type"] === type).length;
  return { ...(await startTts({ endpoint_url: server.endpointUrl, ...config })), server, sentCount };
}

describe("DeepgramTTSPlugin", () => {
  it("streams sentences as Speak messages, ends the turn on Flushed and bills the synthesized characters", async () => {
    const { server, bus, speak, audio, ends, usage } = await startServedTts(
      speakReply([1, 2, 3, 4], FLUSHED),
      { sample_rate: 24000 },
    );
    speak("turn-1", "Hello there.");
    speak("turn-1", "Second sentence.");
    pushPacket(bus, "tts.done", "turn-1");
    await waitUntil(() => ends.length >= 1 && audio.length >= 2 && usage.length >= 1);

    expect(server.urls[0]).toContain("model=aura-2-thalia-en");
    expect(server.urls[0]).toContain("encoding=linear16");
    expect(server.urls[0]).toContain("container=none");
    expect(server.authHeaders[0]).toBe("Token test-deepgram-key");
    expect(server.control).toEqual([
      expect.objectContaining({ type: "Speak", text: "Hello there." }),
      expect.objectContaining({ type: "Flush" }),
      expect.objectContaining({ type: "Speak", text: "Second sentence." }),
      expect.objectContaining({ type: "Flush" }),
    ]);
    expect(audio.every((a) => a.contextId === "turn-1" && a.sampleRateHz === 24000)).toBe(true);
    expect(audio[0]!.audio).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-1" })]);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-1",
        stage: "tts",
        provider: "deepgram",
        model: "aura-2-thalia-en",
        characters: "Hello there.".length + "Second sentence.".length,
      }),
    ]);
  });

  it("emits tts.end when Deepgram streams audio but never acknowledges Flush", async () => {
    const { server, bus, speak, audio, ends, metrics } = await startServedTts(
      speakReply([5, 6, 7, 8]),
      { finish_timeout_ms: 20 },
    );
    speak("turn-timeout", "Finish me.");
    pushPacket(bus, "tts.done", "turn-timeout");
    await waitUntil(() => ends.length >= 1);

    expect(server.control).toEqual([
      expect.objectContaining({ type: "Speak", text: "Finish me." }),
      expect.objectContaining({ type: "Flush" }),
    ]);
    expect(audio).toEqual([
      expect.objectContaining({ contextId: "turn-timeout", audio: new Uint8Array([5, 6, 7, 8]) }),
    ]);
    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-timeout" })]);
    expect(metrics).toContainEqual(expect.objectContaining({
      contextId: "turn-timeout",
      name: "tts.deepgram.finish_timeout",
      value: "20",
    }));
  });

  it("sends Clear and drops further audio on interruption", async () => {
    const { server, sentCount, bus, speak, audio } = await startServedTts();
    speak("turn-x", "Interrupt me.");
    await waitUntil(() => sentCount("Speak") >= 1);
    pushPacket(bus, "interrupt.tts", "turn-x");
    await waitUntil(() => sentCount("Clear") >= 1);

    server.sockets[0]!.send(Buffer.from([9, 9]), { binary: true });
    await delay(30);

    expect(server.control).toEqual([
      expect.objectContaining({ type: "Speak", text: "Interrupt me." }),
      expect.objectContaining({ type: "Flush" }),
      expect.objectContaining({ type: "Clear" }),
    ]);
    expect(audio).toEqual([]);
  });

  it("drops the interrupted turn's trailing PCM instead of misattributing it to the next turn", async () => {
    const { server, sentCount, bus, speak, audio } = await startServedTts();
    speak("turn-1", "First turn.");
    await waitUntil(() => sentCount("Speak") >= 1);
    pushPacket(bus, "interrupt.tts", "turn-1");
    await waitUntil(() => sentCount("Clear") >= 1);
    speak("turn-2", "Second turn.");
    await waitUntil(() => sentCount("Speak") >= 2);

    const socket = server.sockets[0]!;
    socket.send(Buffer.from([9, 9]), { binary: true });
    await delay(20);
    socket.send(JSON.stringify({ type: "Cleared" }));
    await delay(20);
    socket.send(Buffer.from([2, 2]), { binary: true });
    await waitUntil(() => audio.length >= 1);
    await delay(20);

    expect(audio).toEqual([
      expect.objectContaining({ contextId: "turn-2", audio: new Uint8Array([2, 2]) }),
    ]);
  });

  it("emits a typed TTS error when Deepgram returns an Error frame", async () => {
    const { speak, errors } = await startServedTts({
      control: (socket, message) => {
        if (message["type"] === "Speak") socket.send(JSON.stringify({ type: "Error", description: "model not found" }));
      },
    });
    speak("turn-err", "Fail please.");
    await waitUntil(() => errors.length > 0);

    expect(errors[0]).toEqual(
      expect.objectContaining({ kind: "tts.error", contextId: "turn-err", component: "tts" }),
    );
    expect(errors[0]!.cause.message).toContain("model not found");
  });

  it("realigns PCM split across binary frame boundaries", async () => {
    const socketFactory = fakeFactory((message, socket) => {
      if (message["type"] === "Speak") {
        socket.receive(new Uint8Array([0x11, 0x22, 0x33]), true);
        socket.receive(new Uint8Array([0x44]), true);
      }
      if (message["type"] === "Flush") socket.receive(FLUSHED);
    });
    const { bus, speak, audio, ends } = await startTts({ endpoint_url: "ws://fake.test/v1/speak" }, socketFactory);
    speak("turn-a", "Align me.");
    pushPacket(bus, "tts.done", "turn-a");
    await waitUntil(() => ends.length >= 1);

    const allBytes = Buffer.concat(audio.map((a) => Buffer.from(a.audio)));
    expect(allBytes).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44]));
    expect(audio.every((a) => a.audio.byteLength % 2 === 0)).toBe(true);
  });

  it("honors encoding and container overrides on the speak websocket URL", async () => {
    const { server } = await startServedTts(
      {},
      { model: "aura-2-asteria-en", encoding: "mulaw", container: "none", sample_rate: 8000 },
    );

    expect(server.urls[0]).toContain("model=aura-2-asteria-en");
    expect(server.urls[0]).toContain("encoding=mulaw");
    expect(server.urls[0]).toContain("container=none");
    expect(server.urls[0]).toContain("sample_rate=8000");
  });

  it.each(["mulaw", "alaw"] as const)("declares %s output and forwards odd-length frames untouched", async (encoding) => {
    const socketFactory = fakeFactory((message, socket) => {
      if (message["type"] !== "Speak") return;
      socket.receive(new Uint8Array([1, 2, 3]), true);
      socket.receive(new Uint8Array([4, 5]), true);
    });
    const { plugin, speak, audio } = await startTts({ encoding, sample_rate: 8000 }, socketFactory);
    expect(plugin.audioCapabilities).toEqual({
      supportedOutputFormats: [{ encoding, sampleRateHz: 8000, channels: 1 }],
    });
    speak("turn-g711", "Hi.");
    await waitUntil(() => audio.length === 2);
    expect(audio.map((pkt) => Array.from(pkt.audio))).toEqual([[1, 2, 3], [4, 5]]);
    expect(audio[0]).toMatchObject({ encoding, sampleRateHz: 8000 });
  });

  it("emits tts.error when received PCM fails structural validation", async () => {
    const message = "PCM16 payload must contain an even number of bytes";
    const payloadSpy = vi.spyOn(voice, "assertAudioPayload").mockImplementationOnce(() => {
      throw new Error(message);
    });
    const { speak, audio, errors } = await startServedTts(speakReply([1, 2, 3, 4], FLUSHED));
    speak("turn-bad", "Bad framing.");
    await waitUntil(() => errors.length > 0);

    expect(audio).toEqual([]);
    expect(errors[0]).toEqual(
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-bad",
        component: "tts",
        cause: expect.objectContaining({ message }),
      }),
    );
    payloadSpy.mockRestore();
  });
});

describe("DeepgramTTSPlugin sentence streaming", () => {
  async function startSocketTts(config: Record<string, unknown> = {}) {
    let socket!: FakeSocket;
    const tts = await startTts({ finish_timeout_ms: 0, ...config }, () => {
      socket = new FakeSocket();
      setTimeout(() => socket.openNow(), 0);
      return socket;
    });
    const sentTypes = (): unknown[] => socket.sent.map((data) => (JSON.parse(data as string) as JsonMessage)["type"]);
    return {
      ...tts,
      sentTypes,
      sent: (): readonly SocketData[] => socket.sent,
      finish: (contextId: string): void => pushPacket(tts.bus, "tts.done", contextId),
      interrupt: (contextId: string): void => pushPacket(tts.bus, "interrupt.tts", contextId),
      pcm: (...bytes: number[]): void => socket.receive(new Uint8Array(bytes), true),
      flushed: (): void => socket.receive(FLUSHED),
      cleared: (): void => socket.receive(JSON.stringify({ type: "Cleared" })),
      heard: (): unknown[] => tts.audio.map((pkt) => [pkt.contextId, ...pkt.audio]),
    };
  }

  it("plays the first sentence before the reply is finished and ends the turn once, after the last sentence", async () => {
    const t = await startSocketTts();
    t.speak("turn-1", "First sentence.");
    await waitUntil(() => t.sentTypes().length === 2);
    expect(t.sentTypes()).toEqual(["Speak", "Flush"]);
    t.pcm(1, 1);
    t.flushed();
    await waitUntil(() => t.audio.length === 1);

    t.speak("turn-1", "Second sentence.");
    t.finish("turn-1");
    await waitUntil(() => t.sentTypes().length === 4);
    await delay(20);
    expect(t.sentTypes()).toEqual(["Speak", "Flush", "Speak", "Flush"]);
    expect(t.ends).toEqual([]);
    expect(t.usage).toEqual([]);

    t.pcm(2, 2);
    t.flushed();
    await waitUntil(() => t.ends.length === 1 && t.usage.length === 1);
    await delay(20);
    expect(t.heard()).toEqual([["turn-1", 1, 1], ["turn-1", 2, 2]]);
    expect(t.ends).toHaveLength(1);
    expect(t.usage).toEqual([
      expect.objectContaining({ contextId: "turn-1", characters: "First sentence.Second sentence.".length }),
    ]);
  });

  it("ends the turn as soon as the reply finishes when its audio has already arrived", async () => {
    const t = await startSocketTts({ finish_timeout_ms: 60_000 });
    t.speak("turn-1", "Only sentence.");
    await waitUntil(() => t.sentTypes().length === 2);
    t.pcm(1, 1);
    t.flushed();
    await delay(20);
    expect(t.ends).toEqual([]);

    t.finish("turn-1");
    await waitUntil(() => t.ends.length === 1 && t.usage.length === 1);
    expect(t.sentTypes()).toEqual(["Speak", "Flush"]);
    expect(t.usage).toEqual([expect.objectContaining({ contextId: "turn-1", characters: "Only sentence.".length })]);
  });

  it("holds an unfinished sentence until the rest arrives, and flushes an unterminated reply at the end", async () => {
    const t = await startSocketTts();
    t.speak("turn-1", "The deadline is March first,");
    t.speak("turn-1", "but it varies.");
    t.speak("turn-1", "Anything else");
    await waitUntil(() => t.sentTypes().length === 4);
    expect(t.sentTypes()).toEqual(["Speak", "Speak", "Flush", "Speak"]);

    t.finish("turn-1");
    await waitUntil(() => t.sentTypes().length === 5);
    t.flushed();
    await delay(20);
    expect(t.ends).toEqual([]);
    t.flushed();
    await waitUntil(() => t.ends.length === 1);
  });

  it("sends silent text between replies for a provider that closes quiet sockets, without ending or billing a turn", async () => {
    const t = await startSocketTts({ silent_speak_interval_ms: 10 });
    await waitUntil(() => t.sentTypes().length >= 2);
    expect(new Set(t.sent())).toEqual(new Set([JSON.stringify({ type: "Speak", text: "" })]));
    t.speak("turn-1", "Only sentence.");
    t.finish("turn-1");
    await waitUntil(() => t.sentTypes().includes("Flush"));
    t.flushed();
    await waitUntil(() => t.ends.length === 1 && t.usage.length === 1);
    expect(t.usage).toEqual([expect.objectContaining({ characters: "Only sentence.".length })]);
  });

  it("flushes only at the end of the reply when flush_on_sentence is false", async () => {
    const t = await startSocketTts({ flush_on_sentence: false });
    t.speak("turn-1", "One.");
    t.speak("turn-1", "Two.");
    await waitUntil(() => t.sentTypes().length === 2);
    t.finish("turn-1");
    await waitUntil(() => t.sentTypes().length === 3);
    expect(t.sentTypes()).toEqual(["Speak", "Speak", "Flush"]);
  });

  it("stays under Deepgram's 20 flushes a minute on a long reply and still finishes it", async () => {
    const t = await startSocketTts();
    for (let i = 0; i < 30; i += 1) t.speak("turn-1", `Sentence number ${String(i)} is here.`);
    t.finish("turn-1");
    await waitUntil(() => t.sentTypes().at(-1) === "Flush" && t.sentTypes().filter((type) => type === "Speak").length === 30);

    const flushes = t.sentTypes().filter((type) => type === "Flush").length;
    expect(flushes).toBeGreaterThan(1);
    expect(flushes).toBeLessThan(20);
    for (let i = 0; i < flushes; i += 1) {
      expect(t.ends).toEqual([]);
      t.flushed();
    }
    await waitUntil(() => t.ends.length === 1);
  });

  it("clears an interrupted reply and keeps its audio and flushes out of the next turn", async () => {
    const t = await startSocketTts();
    t.speak("turn-1", "First sentence.");
    t.speak("turn-1", "Second sentence.");
    await waitUntil(() => t.sentTypes().length === 4);
    t.pcm(1, 1);
    await waitUntil(() => t.audio.length === 1);
    t.interrupt("turn-1");
    await waitUntil(() => t.sentTypes().at(-1) === "Clear");
    t.speak("turn-2", "Next turn.");
    t.finish("turn-2");
    await waitUntil(() => t.sentTypes().length === 7);

    t.pcm(9, 9);
    t.flushed();
    t.pcm(9, 9);
    t.cleared();
    t.pcm(2, 2);
    await waitUntil(() => t.audio.length === 2);
    await delay(20);
    expect(t.ends).toEqual([]);
    t.flushed();
    await waitUntil(() => t.ends.length === 1);

    expect(t.heard()).toEqual([["turn-1", 1, 1], ["turn-2", 2, 2]]);
    expect(t.ends).toEqual([expect.objectContaining({ contextId: "turn-2" })]);
    expect(t.usage).toEqual([expect.objectContaining({ contextId: "turn-2" })]);
  });
});

describe("DeepgramTTSPlugin while the provider socket is reconnecting", () => {
  it("keeps the bus moving, handles interrupt.tts at once and never sends the cancelled Speak", async () => {
    const sockets: FakeSocket[] = [];
    const { bus, errors } = await startTts({ finish_timeout_ms: 0 }, () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      if (sockets.length === 1) setTimeout(() => socket.openNow(), 0);
      return socket;
    });
    const seen: string[] = [];
    bus.on("interrupt.tts", () => {
      seen.push("interrupt.tts");
    });
    bus.on("user.input", () => {
      seen.push("user.input");
    });

    sockets[0]!.drop();
    pushPacket(bus, "tts.text", "turn-1", { text: "Never spoken." }, 0);
    pushPacket(bus, "tts.done", "turn-1", {}, 0);
    pushPacket(bus, "user.input", "turn-2", { text: "next" }, 0);
    await delay(20);
    expect(seen).toEqual(["user.input"]);

    pushPacket(bus, "interrupt.tts", "turn-1", {}, 0);
    await delay(20);
    expect(seen).toEqual(["user.input", "interrupt.tts"]);

    await waitUntil(() => sockets.length === 2);
    sockets[1]!.openNow();
    await delay(30);

    expect(sockets[1]!.sent).toEqual([]);
    expect(errors.filter((e) => e.contextId === "turn-1")).toEqual([]);
  });

  it("speaks and ends the turn that was waiting for the new connection", async () => {
    const sockets: FakeSocket[] = [];
    const { bus, speak, audio, ends } = await startTts({ finish_timeout_ms: 0 }, () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      if (sockets.length === 1) setTimeout(() => socket.openNow(), 0);
      return socket;
    });
    speak("turn-1", "Lost with the connection.");
    await waitUntil(() => sockets[0]!.sent.length === 2);
    sockets[0]!.drop();
    speak("turn-2", "Spoken after reconnecting.");
    await waitUntil(() => sockets.length === 2);
    sockets[1]!.openNow();
    await waitUntil(() => sockets[1]!.sent.length === 2);

    sockets[1]!.receive(new Uint8Array([7, 7]), true);
    pushPacket(bus, "tts.done", "turn-2");
    await delay(20);
    expect(ends.filter((end) => end.contextId === "turn-2")).toEqual([]);
    sockets[1]!.receive(FLUSHED);
    await waitUntil(() => ends.some((end) => end.contextId === "turn-2"));

    expect(audio.map((pkt) => [pkt.contextId, ...pkt.audio])).toEqual([["turn-2", 7, 7]]);
  });
});
