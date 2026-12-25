import { Decoder as ReferenceDecoder, Encoder as ReferenceEncoder } from "@evan/opus";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createBrowserOpusCodec as createInBrowser } from "./opus-browser.js";
import { createBrowserOpusCodec, createOpusCodecFromModule, opusMemoryByteLength } from "./opus-node.js";
import { readWasmModule } from "./node-wasm.js";
import { OPUS_WASM_BASE64 } from "./opus-bytes.js";

function tones(frequencies: readonly number[], sampleRateHz: number, length: number): Int16Array {
  return Int16Array.from({ length }, (_, index) =>
    Math.round(
      frequencies.reduce((sum, hz) => sum + Math.sin((2 * Math.PI * hz * index) / sampleRateHz), 0) *
        (16_000 / frequencies.length),
    ),
  );
}

function amplitudeAt(samples: Int16Array, frequencyHz: number, sampleRateHz: number): number {
  let re = 0;
  let im = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const phase = (2 * Math.PI * frequencyHz * index) / sampleRateHz;
    re += samples[index]! * Math.cos(phase);
    im += samples[index]! * Math.sin(phase);
  }
  return (2 * Math.hypot(re, im)) / samples.length;
}

function concat(chunks: readonly Int16Array[]): Int16Array {
  const joined = new Int16Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

const byteCount = (packets: readonly Uint8Array[]): number => packets.reduce((sum, packet) => sum + packet.length, 0);

describe("opus codec", () => {
  it.each([
    ["speech", 48_000, [440, 1_200]],
    ["speech", 16_000, [440, 1_200]],
    ["speech", 8_000, [440, 1_200]],
    ["music", 48_000, [440, 9_000]],
    ["music", 24_000, [440, 9_000]],
  ] as const)("round-trips %s at %i Hz", (mode, sampleRateHz, frequencies) => {
    const codec = createBrowserOpusCodec({ mode, sampleRateHz });
    const input = tones(frequencies, sampleRateHz, sampleRateHz);
    const packets = codec.encodePcm16Frame(input);
    const output = concat(packets.map((packet) => codec.decodeOpusFrame(packet)));
    codec.close();

    expect(packets).toHaveLength(50);
    expect(output).toHaveLength(sampleRateHz);
    const steady = output.subarray(sampleRateHz / 5, (sampleRateHz * 4) / 5);
    for (const hz of frequencies) {
      const level = amplitudeAt(steady, hz, sampleRateHz) / (16_000 / frequencies.length);
      expect(Math.abs(20 * Math.log10(level)), `${String(hz)} Hz`).toBeLessThan(3);
    }
  });

  it("spends 32 kbit/s on speech, 96 kbit/s on music, and honours an explicit bitrate", () => {
    const input = tones([220, 440, 1_300, 3_100, 7_900, 12_000], 48_000, 96_000);
    const kilobits = (options: Parameters<typeof createBrowserOpusCodec>[0]): number => {
      const codec = createBrowserOpusCodec(options);
      const bits = byteCount(codec.encodePcm16Frame(input)) * 8;
      codec.close();
      return bits / 2_000;
    };
    expect(kilobits({ mode: "speech" })).toBeGreaterThan(20);
    expect(kilobits({ mode: "speech" })).toBeLessThan(45);
    expect(kilobits({ mode: "music" })).toBeGreaterThan(65);
    expect(kilobits({ mode: "music" })).toBeLessThan(130);
    expect(kilobits({ mode: "speech", bitrate: 12_000 })).toBeLessThan(18);
  });

  it("interoperates with the reference encoder and decoder", () => {
    const input = tones([440], 48_000, 960);
    const codec = createBrowserOpusCodec();
    const reference = {
      encoder: new ReferenceEncoder({ channels: 1, sample_rate: 48_000, application: "voip" }),
      decoder: new ReferenceDecoder({ channels: 1, sample_rate: 48_000 }),
    };
    for (let turn = 0; turn < 10; turn += 1) {
      expect(reference.decoder.decode(codec.encodePcm16Frame(input)[0]!)).toHaveLength(1_920);
      expect(codec.decodeOpusFrame(reference.encoder.encode(new Uint8Array(input.buffer)))).toHaveLength(960);
    }
    codec.close();
  });

  it("encodes the same packets however the PCM is chunked", () => {
    const input = tones([440, 1_200], 48_000, 9_600);
    const whole = createBrowserOpusCodec();
    const chunked = createBrowserOpusCodec();
    const packets: Uint8Array[] = [];
    for (let offset = 0; offset < input.length; offset += 733) {
      packets.push(...chunked.encodePcm16Frame(input.subarray(offset, offset + 733)));
    }
    expect(packets).toEqual(whole.encodePcm16Frame(input));
    whole.close();
    chunked.close();
  });

  it("holds a partial frame until it completes, is flushed, or is reset", () => {
    const codec = createBrowserOpusCodec();
    const half = new Int16Array(480);
    expect(codec.encodePcm16Frame(half)).toEqual([]);
    expect(codec.encodePcm16Frame(half)).toHaveLength(1);
    expect(codec.encodePcm16Frame(half)).toEqual([]);
    expect(codec.encodePcm16Frame(new Int16Array(0), true)).toHaveLength(1);
    expect(codec.encodePcm16Frame(half)).toEqual([]);
    codec.reset();
    expect(codec.encodePcm16Frame(new Int16Array(0), true)).toEqual([]);
    codec.close();
  });

  it("rejects malformed packets and unsupported rates with an error", () => {
    const codec = createBrowserOpusCodec();
    expect(() => codec.decodeOpusFrame(new Uint8Array(0))).toThrow(RangeError);
    expect(() => codec.decodeOpusFrame(new Uint8Array(9_000))).toThrow(RangeError);
    expect(() => codec.decodeOpusFrame(Uint8Array.of(0xff, 0xff))).toThrow(/opus: /);
    codec.close();
    expect(() => createBrowserOpusCodec({ sampleRateHz: 44_100 as 48_000 })).toThrow(/opus: /);
  });

  it("frees its encoder and decoder on close and on drop", () => {
    const mod = readWasmModule("opus_simd.wasm");
    createOpusCodecFromModule(mod).close();
    const before = opusMemoryByteLength(mod);
    for (let index = 0; index < 2_000; index += 1) {
      const codec = createOpusCodecFromModule(mod);
      if (index % 2 === 0) codec.close();
      else codec.drop();
      codec.close();
    }
    expect(opusMemoryByteLength(mod)).toBe(before);
  });

  it("refuses use after close", () => {
    const codec = createBrowserOpusCodec();
    codec.close();
    expect(() => codec.encodePcm16Frame(new Int16Array(960))).toThrow(/closed/);
    expect(() => codec.decodeOpusFrame(Uint8Array.of(0xf8))).toThrow(/closed/);
  });

  it("keeps working when its memory grows under many live codecs", () => {
    const codecs = Array.from({ length: 400 }, () => createBrowserOpusCodec());
    const input = tones([440], 48_000, 960);
    const expected = codecs[0]!.encodePcm16Frame(input);
    expect(codecs.at(-1)!.encodePcm16Frame(input)).toEqual(expected);
    expect(codecs.at(-1)!.decodeOpusFrame(expected[0]!)).toHaveLength(960);
    for (const codec of codecs) codec.close();
  });

  it("produces the same packets from the browser loader", async () => {
    const input = tones([440, 1_200], 48_000, 4_800);
    const node = createBrowserOpusCodec({ mode: "music" });
    const browser = await createInBrowser({ mode: "music" });
    expect(browser.encodePcm16Frame(input)).toEqual(node.encodePcm16Frame(input));
    node.close();
    browser.close();
  });

  it("ships base64 bytes identical to the binary", () => {
    const file = readFileSync(new URL("../wasm/opus_simd.wasm", import.meta.url));
    expect(Buffer.from(OPUS_WASM_BASE64, "base64").equals(file)).toBe(true);
  });
});
