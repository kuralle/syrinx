import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { SyrinxBrowserClient, type SyrinxBrowserClientEvent } from "./index.js";
import type { ClientTransport, ClientTransportHandlers } from "./transport.js";
import * as browserOpus from "./browser-opus.js";
import { createBrowserOpusCodec, pickBrowserWireCodec } from "./browser-opus.js";

class FakeTransport implements ClientTransport {
  readonly sent: unknown[] = [];
  handlers: ClientTransportHandlers = {};
  connected = false;

  setHandlers(handlers: ClientTransportHandlers): void {
    this.handlers = handlers;
  }

  connect(_url: string): void {
    this.connected = true;
    this.handlers.onOpen?.();
  }

  disconnect(): void {
    this.connected = false;
    this.handlers.onClose?.(1000, "");
  }

  sendAudio(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  sendJson(value: unknown): void {
    this.sent.push(JSON.stringify(value));
  }

  json(type: string): Record<string, unknown> | undefined {
    return this.sent
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .find((message) => message["type"] === type);
  }

  uplink() {
    return this.sent
      .filter((entry): entry is Uint8Array => entry instanceof Uint8Array)
      .map((entry) => decodeSyrinxAudioEnvelope(entry));
  }
}

const clients: SyrinxBrowserClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  vi.restoreAllMocks();
});

function connectClient(audioMode?: "speech" | "music") {
  const transport = new FakeTransport();
  const client = new SyrinxBrowserClient({
    url: "ws://unused/ws",
    transport,
    reconnect: false,
    keepaliveIntervalMs: false,
    ...(audioMode ? { audioMode } : {}),
  });
  clients.push(client);
  const events: SyrinxBrowserClientEvent[] = [];
  client.on((event) => events.push(event));
  client.connect();
  const negotiate = async (supportedInputCodecs = ["pcm_s16le", "opus"], outputSampleRateHz = 48000): Promise<void> => {
    transport.handlers.onMessage?.(JSON.stringify({
      type: "ready",
      sessionId: "sess-fake",
      audio: {
        inputSampleRateHz: 16000,
        outputSampleRateHz,
        encoding: "opus",
        supportedInputCodecs,
        channels: 1,
        binaryEnvelope: "syrinx.audio.v2",
      },
    }));
    await vi.waitFor(() => expect(transport.json("codec_capability")).toBeDefined(), { timeout: 2_000 });
  };
  return { client, transport, events, negotiate };
}

describe("browser opus negotiation", () => {
  it.each([
    [["pcm_s16le", "opus"], true, "opus"],
    [["pcm_s16le", "opus"], false, "pcm_s16le"],
    [["pcm_s16le"], true, "pcm_s16le"],
  ])("for a server accepting %j with opus available %s picks %s", (supported, available, codec) => {
    expect(pickBrowserWireCodec(supported, available)).toBe(codec);
  });

  it("flushes pre-ready uplink audio in negotiated opus, not pcm", async () => {
    const { client, transport, events, negotiate } = connectClient();
    expect(events.map((event) => event.type)).toEqual(["open"]);
    client.sendAudioPcm(new Uint8Array(640).fill(1, 0, 1), 16000, { contextId: "turn-early" });
    expect(transport.uplink()).toEqual([]);

    await negotiate(undefined, 16000);
    const uplink = transport.uplink();
    expect(uplink.length).toBeGreaterThan(0);
    for (const { header } of uplink) expect(header.encoding).toBe("opus");
    const announced = transport.json("turn_change");
    expect(announced?.["turnId"]).toBe("turn-early");
    expect(uplink[0]!.header.turnEpoch).toBe(announced?.["turnEpoch"]);
  });

  it.each([
    ["opus", ["pcm_s16le", "opus"]],
    ["pcm_s16le", ["pcm_s16le"]],
  ])("stamps music mode on %s uplink frames and announces it to the server", async (encoding, codecs) => {
    const { client, transport, negotiate } = connectClient("music");
    await negotiate(codecs);
    client.sendAudioPcm(new Uint8Array(1_920), 48_000);
    await vi.waitFor(() => expect(transport.uplink()[0]?.header).toMatchObject({ encoding, audioMode: "music" }));
    expect(transport.json("codec_capability")).toEqual({
      type: "codec_capability",
      downlinkEncoding: encoding,
      audioMode: "music",
    });
  });

  it("sends decodable 48 kHz speech frames and leaves the mode to the server unless one is chosen", async () => {
    const { client, transport, negotiate } = connectClient();
    await negotiate();
    client.sendAudioPcm(new Uint8Array(640).fill(1, 0, 1), 16_000, { contextId: "turn-opus" });
    await vi.waitFor(() => expect(transport.uplink().length).toBeGreaterThan(0));
    const [frame] = transport.uplink();
    expect(frame!.header).toMatchObject({ encoding: "opus", audioMode: "speech", sampleRateHz: 48_000 });
    const server = await createBrowserOpusCodec();
    expect(server.decodeOpusFrame(frame!.audio).length).toBeGreaterThan(0);
    server.close();
    expect(transport.json("codec_capability")).toEqual({ type: "codec_capability", downlinkEncoding: "opus" });
  });

  it("plays an opus downlink announced by an opus tts_chunk", async () => {
    const { transport, events, negotiate } = connectClient();
    await negotiate();
    const server = await createBrowserOpusCodec();
    const [packet] = server.encodePcm16Frame(new Int16Array(960).fill(1_000));
    transport.handlers.onMessage?.(JSON.stringify({
      type: "tts_chunk",
      sequence: 1,
      sampleRateHz: 48_000,
      encoding: "opus",
      channels: 1,
      byteLength: packet!.byteLength,
      durationMs: 20,
    }));
    transport.handlers.onAudio?.(browserOpus.encodeBrowserOpusEnvelope(packet!, 48_000, { sequence: 1 }).slice().buffer);
    server.close();
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    const heard = events.flatMap((event) => (event.type === "audio" ? [event] : []));
    expect(heard).toMatchObject([{ metadata: { audioMode: "speech" } }]);
    expect(heard[0]!.data.byteLength).toBe(1_920);
  });

  it("reports pcm downlink when opus load fails", async () => {
    vi.spyOn(browserOpus, "createBrowserOpusCodec").mockRejectedValue(new Error("opus unavailable"));
    const { transport, negotiate } = connectClient();
    await negotiate();
    expect(transport.json("codec_capability")).toMatchObject({ downlinkEncoding: "pcm_s16le" });
  });
});
