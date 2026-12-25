import { describe, expect, it, vi } from "vitest";
import { Decoder as OpusDecoder } from "@evan/opus";
import { decodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { pcm16BytesToSamples } from "@kuralle-syrinx/core/audio";
import { SyrinxBrowserClient } from "./index.js";
import type { ClientTransport, ClientTransportHandlers } from "./transport.js";
import * as browserOpus from "./browser-opus.js";
import { pickBrowserWireCodec, createBrowserOpusCodec } from "./browser-opus.js";

async function pollUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

class FakeTransport implements ClientTransport {
  readonly sent: unknown[] = [];
  private handlers: ClientTransportHandlers = {};
  private open = false;

  get connected(): boolean {
    return this.open;
  }

  setHandlers(handlers: ClientTransportHandlers): void {
    this.handlers = handlers;
  }

  connect(_url: string): void {
    this.open = true;
    this.handlers.onOpen?.();
  }

  disconnect(): void {
    this.open = false;
    this.handlers.onClose?.(1000, "");
  }

  sendAudio(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  sendJson(value: unknown): void {
    this.sent.push(JSON.stringify(value));
  }

  emitMessage(data: string): void {
    this.handlers.onMessage?.(data);
  }

  emitAudio(data: ArrayBuffer): void {
    this.handlers.onAudio?.(data);
  }
}

describe("ClientTransport seam", () => {
  it("drives SyrinxBrowserClient through an injected fake transport", () => {
    const transport = new FakeTransport();
    const client = new SyrinxBrowserClient({
      url: "ws://unused/ws",
      transport,
      reconnect: false,
      keepaliveIntervalMs: false,
    });
    const events: string[] = [];
    client.on((event) => events.push(event.type));
    client.connect();

    expect(events).toContain("open");
    transport.emitMessage(JSON.stringify({
      type: "ready",
      sessionId: "sess-fake",
      audio: {
        inputSampleRateHz: 16000,
        outputSampleRateHz: 16000,
        encoding: "pcm_s16le",
        channels: 1,
      },
    }));
    client.sendAudioPcm(new Uint8Array([1, 0, 2, 0]), 16000);
    expect(transport.sent.length).toBeGreaterThan(0);
  });
});

describe("browser opus negotiation", () => {
  it("prefers opus when the server advertises it", () => {
    expect(pickBrowserWireCodec(["pcm_s16le", "opus"], true)).toBe("opus");
    expect(pickBrowserWireCodec(["pcm_s16le", "opus"], false)).toBe("pcm_s16le");
    expect(pickBrowserWireCodec(["pcm_s16le"], true)).toBe("pcm_s16le");
  });

  it("produces opus frames and decodes them back to PCM16 samples", async () => {
    const codec = await createBrowserOpusCodec();
    const pcm = new Int16Array(960);
    pcm[0] = 1000;
    const wire = codec.encodePcm16Frame(pcm, true)[0]!;
    expect(wire.byteLength).toBeGreaterThan(0);
    expect(codec.decodeOpusFrame(wire).length).toBeGreaterThan(0);
  });

  it("flushes pre-ready uplink audio in negotiated opus, not pcm", async () => {
    const transport = new FakeTransport();
    const client = new SyrinxBrowserClient({
      url: "ws://unused/ws",
      transport,
      reconnect: false,
      keepaliveIntervalMs: false,
    });
    client.connect();

    const pcm = new Uint8Array(640);
    pcm[0] = 1;
    pcm[1] = 0;
    client.sendAudioPcm(pcm, 16000, { contextId: "turn-early" });

    expect(transport.sent.filter((entry) => entry instanceof Uint8Array)).toHaveLength(0);

    transport.emitMessage(JSON.stringify({
      type: "ready",
      sessionId: "sess-opus-early",
      audio: {
        inputSampleRateHz: 16000,
        outputSampleRateHz: 16000,
        encoding: "opus",
        supportedInputCodecs: ["pcm_s16le", "opus"],
        channels: 1,
        binaryEnvelope: "syrinx.audio.v2",
      },
    }));

    await pollUntil(
      () => transport.sent.some((entry) => {
        if (typeof entry !== "string") return false;
        return (JSON.parse(entry) as { type?: string }).type === "codec_capability";
      }),
      3_000,
      "codec_capability",
    );

    const uplink = transport.sent.filter((entry): entry is Uint8Array => entry instanceof Uint8Array);
    expect(uplink.length).toBeGreaterThan(0);
    for (const frame of uplink) {
      expect(decodeSyrinxAudioEnvelope(frame).header.encoding).toBe("opus");
    }
    const announced = transport.sent
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => JSON.parse(entry) as { type: string; turnId?: string; turnEpoch?: number })
      .find((message) => message.type === "turn_change");
    expect(announced?.turnId).toBe("turn-early");
    expect(decodeSyrinxAudioEnvelope(uplink[0]!).header.turnEpoch).toBe(announced?.turnEpoch);
  });

  it("encodes uplink envelopes as opus after ready negotiation", async () => {
    const transport = new FakeTransport();
    const client = new SyrinxBrowserClient({
      url: "ws://unused/ws",
      transport,
      reconnect: false,
      keepaliveIntervalMs: false,
    });
    client.connect();
    transport.emitMessage(JSON.stringify({
      type: "ready",
      sessionId: "sess-opus",
      audio: {
        inputSampleRateHz: 16000,
        outputSampleRateHz: 16000,
        encoding: "opus",
        supportedInputCodecs: ["pcm_s16le", "opus"],
        channels: 1,
        binaryEnvelope: "syrinx.audio.v2",
      },
    }));

    await vi.waitFor(() => transport.sent.length > 0, { timeout: 50 }).catch(() => undefined);

    const pcm = new Uint8Array(640);
    pcm[0] = 1;
    pcm[1] = 0;
    client.sendAudioPcm(pcm, 16000, { contextId: "turn-opus" });

    await vi.waitFor(() => transport.sent.some((entry) => {
      if (!(entry instanceof Uint8Array)) return false;
      return decodeSyrinxAudioEnvelope(entry).header.encoding === "opus";
    }), { timeout: 3_000 });

    const envelopeBytes = transport.sent.find((entry): entry is Uint8Array => {
      if (!(entry instanceof Uint8Array)) return false;
      return decodeSyrinxAudioEnvelope(entry).header.encoding === "opus";
    })!;
    const envelope = decodeSyrinxAudioEnvelope(envelopeBytes);
    expect(envelope.header.sampleRateHz).toBe(48000);
    const reference = pcm16BytesToSamples(
      new OpusDecoder({ channels: 1, sample_rate: 48000 }).decode(envelope.audio),
    );
    expect(reference.length).toBeGreaterThan(0);
  });
});

describe("browser downlink codec capability", () => {
  async function negotiated(audioMode?: "speech" | "music", supportedInputCodecs = ["pcm_s16le", "opus"]) {
    const transport = new FakeTransport();
    const client = new SyrinxBrowserClient({
      url: "ws://unused/ws",
      transport,
      reconnect: false,
      keepaliveIntervalMs: false,
      ...(audioMode ? { audioMode } : {}),
    });
    const errors: unknown[] = [];
    const heard: Array<{ data: ArrayBuffer; mode: string | undefined }> = [];
    client.on((event) => {
      if (event.type === "error") errors.push(event.error);
      if (event.type === "audio") heard.push({ data: event.data, mode: event.metadata?.audioMode });
    });
    client.connect();
    transport.emitMessage(JSON.stringify({
      type: "ready",
      audio: {
        inputSampleRateHz: 16000,
        outputSampleRateHz: 48000,
        encoding: "pcm_s16le",
        supportedInputCodecs,
        channels: 1,
      },
    }));
    const capability = (): Record<string, unknown> | undefined =>
      transport.sent
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => JSON.parse(entry) as Record<string, unknown>)
        .find((entry) => entry["type"] === "codec_capability");
    await pollUntil(() => capability() !== undefined, 2_000, "codec_capability");
    const uplink = () =>
      transport.sent
        .filter((entry): entry is Uint8Array => entry instanceof Uint8Array)
        .map((entry) => decodeSyrinxAudioEnvelope(entry).header);
    return { client, transport, capability, uplink, errors, heard };
  }

  it.each([
    ["opus", ["pcm_s16le", "opus"]],
    ["pcm_s16le", ["pcm_s16le"]],
  ])("stamps music mode on %s uplink frames and announces it to the server", async (encoding, codecs) => {
    const { client, capability, uplink } = await negotiated("music", codecs);
    client.sendAudioPcm(new Uint8Array(1_920), 48_000);
    await pollUntil(() => uplink().length > 0, 2_000, "uplink audio");
    expect(uplink()[0]).toMatchObject({ encoding, audioMode: "music" });
    expect(capability()).toEqual({ type: "codec_capability", downlinkEncoding: encoding, audioMode: "music" });
    client.close();
  });

  it("sends speech frames and leaves the mode to the server unless one is chosen", async () => {
    const { client, capability, uplink } = await negotiated();
    client.sendAudioPcm(new Uint8Array(1_920), 48_000);
    await pollUntil(() => uplink().length > 0, 2_000, "uplink audio");
    expect(uplink()[0]).toMatchObject({ encoding: "opus", audioMode: "speech" });
    expect(capability()).toEqual({ type: "codec_capability", downlinkEncoding: "opus" });
    client.close();
  });

  it("plays an opus downlink announced by an opus tts_chunk", async () => {
    const { client, transport, errors, heard } = await negotiated();
    const server = await createBrowserOpusCodec();
    const [packet] = server.encodePcm16Frame(new Int16Array(960).fill(1_000));
    transport.emitMessage(JSON.stringify({
      type: "tts_chunk",
      sequence: 1,
      sampleRateHz: 48_000,
      encoding: "opus",
      channels: 1,
      byteLength: packet!.byteLength,
      durationMs: 20,
    }));
    const frame = browserOpus.encodeBrowserOpusEnvelope(packet!, 48_000, { sequence: 1 });
    transport.emitAudio(frame.slice().buffer);
    expect(errors).toEqual([]);
    expect(heard).toMatchObject([{ mode: "speech" }]);
    expect(heard[0]!.data.byteLength).toBe(1_920);
    server.close();
    client.close();
  });

  it("reports pcm downlink when opus load fails", async () => {
    vi.spyOn(browserOpus, "createBrowserOpusCodec").mockRejectedValue(new Error("opus unavailable"));

    const transport = new FakeTransport();
    const client = new SyrinxBrowserClient({
      url: "ws://unused/ws",
      transport,
      reconnect: false,
      keepaliveIntervalMs: false,
    });
    client.connect();
    transport.emitMessage(JSON.stringify({
      type: "ready",
      sessionId: "sess-pcm-downlink",
      audio: {
        inputSampleRateHz: 16000,
        outputSampleRateHz: 16000,
        encoding: "opus",
        supportedInputCodecs: ["pcm_s16le", "opus"],
        channels: 1,
        binaryEnvelope: "syrinx.audio.v2",
      },
    }));

    await vi.waitFor(() => transport.sent.some((entry) => {
      if (typeof entry !== "string") return false;
      const message = JSON.parse(entry) as { type?: string; downlinkEncoding?: string };
      return message.type === "codec_capability" && message.downlinkEncoding === "pcm_s16le";
    }), { timeout: 3_000 });

    vi.restoreAllMocks();
  });
});
