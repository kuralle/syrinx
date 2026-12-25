import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { getMediaKernel as getBrowserKernel, getWasmBytes, initMediaKernel } from "./browser.js";
import { setMediaKernel, telnyxInbound, telnyxOutbound, twilioInbound, twilioOutbound } from "./index.js";
import { createMediaKernel, type KernelResampler } from "./kernel.js";
import { getMediaKernel } from "./node.js";

type WasmRuntime = {
  readonly Module: (new (bytes: Uint8Array) => WebAssembly.Module) & {
    imports(mod: WebAssembly.Module): readonly unknown[];
  };
};

const runtime = (globalThis as unknown as { WebAssembly: WasmRuntime }).WebAssembly;
const wasmFile = readFileSync(new URL("../wasm/syrinx_media.wasm", import.meta.url));
const PRIME_CHUNKS = [13, 37, 53, 97, 173, 29, 89, 211, 41, 127, 2, 1, 3, 1009];
const ALL_PCM16 = Int16Array.from({ length: 65_536 }, (_, index) => index - 32_768);
const ALL_CODES = Uint8Array.from({ length: 256 }, (_, index) => index);

function referenceMuLawDecode(code: number): number {
  const u = ~code & 0xff;
  const magnitude = ((((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 0x07)) - 0x84;
  return u & 0x80 ? -magnitude : magnitude;
}

function referenceMuLawEncode(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(Math.abs(sample), 32_635) + 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  return ~(sign | (exponent << 4) | ((magnitude >> (exponent + 3)) & 0x0f)) & 0xff;
}

function referenceALawDecode(code: number): number {
  const a = code ^ 0x55;
  const exponent = (a >> 4) & 0x07;
  const mantissa = a & 0x0f;
  const magnitude = exponent === 0 ? (mantissa << 4) + 8 : ((mantissa << 4) + 0x108) << (exponent - 1);
  return a & 0x80 ? magnitude : -magnitude;
}

function referenceALawEncode(sample: number): number {
  const sign = sample < 0 ? 0 : 0x80;
  const magnitude = Math.min(Math.abs(sample), 32_635);
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  const mantissa = exponent === 0 ? (magnitude >> 4) & 0x0f : (magnitude >> (exponent + 3)) & 0x0f;
  return (sign | (exponent << 4) | mantissa) ^ 0x55;
}

function tone(frequencyHz: number, sampleRateHz: number, length: number, amplitude = 30_000): Int16Array {
  return Int16Array.from({ length }, (_, index) =>
    Math.round(amplitude * Math.sin((2 * Math.PI * frequencyHz * index) / sampleRateHz)),
  );
}

function programme(length: number): Int16Array {
  let seed = 1;
  return Int16Array.from({ length }, (_, index) => {
    seed = (seed * 48_271) % 2_147_483_647;
    const noise = (seed / 2_147_483_647 - 0.5) * 24_000;
    return Math.round(noise + 14_000 * Math.sin(index * 0.11) + 6_000 * Math.sin(index * 0.73));
  });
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

function rmsOf(samples: Int16Array): number {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.sqrt(energy / samples.length);
}

function decibels(ratio: number): number {
  return 20 * Math.log10(ratio);
}

function convert(sourceHz: number, targetHz: number, input: Int16Array): Int16Array {
  const resampler = getMediaKernel().createResampler(sourceHz, targetHz);
  const output = resampler.processPcm16(input);
  resampler.close();
  return output;
}

function steadyState(sourceHz: number, targetHz: number, frequencyHz: number): Int16Array {
  return convert(sourceHz, targetHz, tone(frequencyHz, sourceHz, sourceHz)).subarray(targetHz / 4, (targetHz * 3) / 4);
}

function inPieces<T extends Uint8Array | Int16Array>(
  input: T,
  unit: number,
  run: (piece: T) => ArrayLike<number>,
): number[] {
  const output: number[] = [];
  let offset = 0;
  for (let turn = 0; offset < input.length; turn += 1) {
    const end = Math.min(input.length, offset + PRIME_CHUNKS[turn % PRIME_CHUNKS.length]! * unit);
    output.push(...Array.from(run(input.subarray(offset, end) as T)));
    offset = end;
  }
  return output;
}

describe("wasm artifact", () => {
  it("is under 32 KiB and imports nothing from the host", () => {
    expect(wasmFile.byteLength).toBeLessThan(32 * 1024);
    expect(runtime.Module.imports(new runtime.Module(wasmFile))).toEqual([]);
  });

  it("stays within 512 KiB of linear memory under load", () => {
    const kernel = createMediaKernel(new runtime.Module(wasmFile));
    const resampler = kernel.createResampler(44_100, 16_000);
    resampler.processPcm16(programme(100_000));
    kernel.encodeMuLaw(programme(100_000));
    resampler.close();
    expect(kernel.memoryByteLength()).toBeLessThanOrEqual(512 * 1024);
  });

  it("cold-starts a resampler in under 5 ms", () => {
    const timings = Array.from({ length: 5 }, () => {
      const start = performance.now();
      createMediaKernel(new runtime.Module(wasmFile)).createResampler(24_000, 8_000);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    expect(timings[2]).toBeLessThan(5);
  });

  it("ships base64 bytes identical to the binary", () => {
    expect(Buffer.from(getWasmBytes()).equals(wasmFile)).toBe(true);
  });
});

describe("G.711", () => {
  it("decodes all 256 codes bit-exactly in both laws", () => {
    const kernel = getMediaKernel();
    expect(Array.from(kernel.decodeMuLaw(ALL_CODES))).toEqual(Array.from(Int16Array.from(ALL_CODES, referenceMuLawDecode)));
    expect(Array.from(kernel.decodeALaw(ALL_CODES))).toEqual(Array.from(Int16Array.from(ALL_CODES, referenceALawDecode)));
  });

  it("encodes all 65,536 PCM16 values bit-exactly in both laws", () => {
    const kernel = getMediaKernel();
    expect(Buffer.from(kernel.encodeMuLaw(ALL_PCM16)).equals(Buffer.from(Array.from(ALL_PCM16, referenceMuLawEncode)))).toBe(true);
    expect(Buffer.from(kernel.encodeALaw(ALL_PCM16)).equals(Buffer.from(Array.from(ALL_PCM16, referenceALawEncode)))).toBe(true);
  });

  it("encodes lengths that leave a partial vector without touching neighbours", () => {
    const kernel = getMediaKernel();
    for (let length = 0; length <= 40; length += 1) {
      const input = programme(length);
      expect(Array.from(kernel.encodeMuLaw(input))).toEqual(Array.from(input, referenceMuLawEncode));
      expect(Array.from(kernel.encodeALaw(input))).toEqual(Array.from(input, referenceALawEncode));
    }
  });
});

describe("resampler quality", () => {
  it.each([
    [24_000, 8_000, [100, 500, 1_000, 1_500, 2_000]],
    [8_000, 16_000, [100, 500, 1_000, 2_000, 3_000]],
    [48_000, 16_000, [100, 1_000, 2_000, 3_000, 4_000]],
    [24_000, 16_000, [100, 1_000, 3_000, 4_000, 5_000]],
    [16_000, 24_000, [100, 1_000, 3_000, 4_000, 5_000]],
    [16_000, 8_000, [100, 500, 1_000, 2_000, 2_500]],
  ])("holds the %i -> %i passband within 0.1 dB", (sourceHz, targetHz, frequencies) => {
    for (const frequencyHz of frequencies) {
      const amplitude = amplitudeAt(steadyState(sourceHz, targetHz, frequencyHz), frequencyHz, targetHz);
      expect(Math.abs(decibels(amplitude / 30_000))).toBeLessThan(0.1);
    }
  });

  it.each([
    [24_000, 8_000],
    [16_000, 8_000],
    [48_000, 16_000],
    [48_000, 24_000],
  ])("keeps %i -> %i flat within 0.5 dB up to 85% of the output Nyquist rate", (sourceHz, targetHz) => {
    for (let step = 1; step <= 34; step += 1) {
      const frequencyHz = (step * targetHz) / 80;
      const amplitude = amplitudeAt(steadyState(sourceHz, targetHz, frequencyHz), frequencyHz, targetHz);
      expect(Math.abs(decibels(amplitude / 30_000)), `${String(frequencyHz)} Hz`).toBeLessThanOrEqual(0.5);
    }
  });

  it("rejects every alias from 5 to 7 kHz by at least 60 dB from 24k to 8k", () => {
    for (let frequencyHz = 5_000; frequencyHz <= 7_000; frequencyHz += 50) {
      const output = steadyState(24_000, 8_000, frequencyHz);
      const rejection = decibels(30_000 / Math.SQRT2 / rmsOf(output));
      expect(rejection, `${String(frequencyHz)} Hz`).toBeGreaterThanOrEqual(60);
    }
  });

  it("rejects the 5 kHz image of a 3 kHz tone by at least 55 dB from 8k to 16k", () => {
    const output = steadyState(8_000, 16_000, 3_000);
    expect(decibels(amplitudeAt(output, 3_000, 16_000) / amplitudeAt(output, 5_000, 16_000))).toBeGreaterThanOrEqual(55);
  });
});

describe("AUD-007 chunk continuity", () => {
  it.each([
    [24_000, 8_000],
    [8_000, 16_000],
    [48_000, 16_000],
    [24_000, 16_000],
    [16_000, 24_000],
    [16_000, 8_000],
    [48_000, 24_000],
    [44_100, 16_000],
  ])("gives identical samples whole or in prime-sized chunks for %i -> %i", (sourceHz, targetHz) => {
    const input = programme(sourceHz);
    const streaming = getMediaKernel().createResampler(sourceHz, targetHz);
    const pieces = inPieces(input, 1, (piece) => streaming.processPcm16(piece));
    streaming.close();
    expect(pieces).toEqual(Array.from(convert(sourceHz, targetHz, input)));
  });

  it("keeps the fused telephony paths identical across chunk boundaries", () => {
    const kernel = getMediaKernel();
    const ulaw = kernel.encodeMuLaw(programme(8_000));
    const pcm24 = new Uint8Array(programme(24_000).buffer);
    const oneShot = (source: number, target: number, run: (r: KernelResampler) => Uint8Array): number[] => {
      const resampler = kernel.createResampler(source, target);
      const output = Array.from(run(resampler));
      resampler.close();
      return output;
    };
    const up = kernel.createResampler(8_000, 16_000);
    const down = kernel.createResampler(24_000, 8_000);
    expect(inPieces(ulaw, 1, (piece) => twilioInbound(up, piece))).toEqual(
      oneShot(8_000, 16_000, (r) => twilioInbound(r, ulaw)),
    );
    expect(inPieces(pcm24, 2, (piece) => twilioOutbound(down, piece))).toEqual(
      oneShot(24_000, 8_000, (r) => twilioOutbound(r, pcm24)),
    );
    up.close();
    down.close();
  });
});

describe("clock drift", () => {
  it.each([48_000, 44_100])(
    "emits exactly one hour of 16 kHz audio from one hour at %i Hz",
    (sourceHz) => {
      const resampler = getMediaKernel().createResampler(sourceHz, 16_000);
      const block = programme(2_048);
      const total = sourceHz * 3_600;
      let produced = 0;
      for (let consumed = 0; consumed < total; consumed += block.length) {
        produced += resampler.processPcm16(block.subarray(0, Math.min(block.length, total - consumed))).length;
      }
      resampler.close();
      expect(produced).toBe(16_000 * 3_600);
    },
    60_000,
  );
});

describe("flush and alignment", () => {
  it.each([
    [24_000, 8_000],
    [8_000, 16_000],
    [24_000, 16_000],
  ])("drains the tail held by the filter for %i -> %i", (sourceHz, targetHz) => {
    const input = new Int16Array(sourceHz / 10);
    input.set(tone(500, sourceHz, 8), input.length - 8);
    const expected = (rmsOf(input) ** 2 * input.length * targetHz) / sourceHz;
    const resampler = getMediaKernel().createResampler(sourceHz, targetHz);
    const head = resampler.processPcm16(input);
    const tail = resampler.flush();
    resampler.close();
    const energy = (samples: Int16Array): number => samples.reduce((sum, sample) => sum + sample * sample, 0);
    expect(energy(head)).toBeLessThan(expected * 0.5);
    expect(energy(head) + energy(tail)).toBeGreaterThan(expected * 0.8);
  });

  it("starts from silence again after a flush", () => {
    const input = programme(960);
    const resampler = getMediaKernel().createResampler(24_000, 8_000);
    const first = resampler.processPcm16(input);
    resampler.flush();
    expect(Array.from(resampler.processPcm16(input))).toEqual(Array.from(first));
    resampler.close();
  });

  it.each([
    [8_000, 16_000],
    [16_000, 24_000],
  ])("removes the filter delay when aligned for %i -> %i", (sourceHz, targetHz) => {
    const resampler = getMediaKernel().createResampler(sourceHz, targetHz);
    resampler.align();
    const head = resampler.processPcm16(tone(500, sourceHz, sourceHz / 10, 10_000));
    resampler.close();
    const expected = tone(500, targetHz, head.length, 10_000);
    for (let index = 40; index < head.length - 40; index += 1) {
      expect(Math.abs(head[index]! - expected[index]!)).toBeLessThanOrEqual(12);
    }
  });
});

describe("telephony helpers", () => {
  it("match decode-then-resample and resample-then-encode for both laws", () => {
    const kernel = getMediaKernel();
    const narrow = programme(160);
    const wide = programme(480);
    const wideBytes = new Uint8Array(wide.buffer);
    const laws = [
      { inbound: twilioInbound, outbound: twilioOutbound, encode: kernel.encodeMuLaw, decode: kernel.decodeMuLaw },
      { inbound: telnyxInbound, outbound: telnyxOutbound, encode: kernel.encodeALaw, decode: kernel.decodeALaw },
    ];
    for (const law of laws) {
      const code = law.encode(narrow);
      const up = kernel.createResampler(8_000, 16_000);
      const inbound = law.inbound(up, code);
      up.close();
      expect(Array.from(new Int16Array(inbound.buffer))).toEqual(Array.from(convert(8_000, 16_000, law.decode(code))));
      const down = kernel.createResampler(24_000, 8_000);
      expect(Array.from(law.outbound(down, wideBytes))).toEqual(Array.from(law.encode(convert(24_000, 8_000, wide))));
      down.close();
    }
  });
});

describe("float input", () => {
  it("matches the PCM16 path for exactly representable samples", () => {
    const input = programme(4_800);
    const floats = Float32Array.from(input, (sample) => sample / 32_768);
    const resampler = getMediaKernel().createResampler(48_000, 16_000);
    const output = resampler.processFloat32(floats);
    resampler.close();
    expect(Array.from(output)).toEqual(Array.from(convert(48_000, 16_000, input)));
  });

  it("saturates out-of-range samples instead of wrapping", () => {
    const resampler = getMediaKernel().createResampler(16_000, 16_000);
    expect(Array.from(resampler.processFloat32(Float32Array.from([2, -2, 1, -1, 0])))).toEqual([
      32_767, -32_768, 32_767, -32_768, 0,
    ]);
    resampler.close();
  });
});

describe("loudness", () => {
  it("measures RMS as a fraction of full scale", () => {
    const input = programme(40_003);
    expect(getMediaKernel().pcm16Rms(input)).toBeCloseTo(rmsOf(input) / 32_768, 9);
    expect(getMediaKernel().pcm16Rms(new Int16Array(320).fill(-32_768))).toBe(1);
    expect(getMediaKernel().pcm16Rms(new Int16Array(0))).toBe(0);
  });
});

describe("resampler lifecycle", () => {
  it("serves more concurrent streams than one instance holds", () => {
    const kernel = createMediaKernel(new runtime.Module(wasmFile));
    const input = programme(480);
    const streams = Array.from({ length: 200 }, () => kernel.createResampler(24_000, 8_000));
    const expected = Array.from(convert(24_000, 8_000, input));
    for (const stream of streams) {
      expect(Array.from(stream.processPcm16(input))).toEqual(expected);
      stream.close();
    }
  });

  it("reuses slots released by close", () => {
    const kernel = createMediaKernel(new runtime.Module(wasmFile));
    const before = kernel.memoryByteLength();
    for (let index = 0; index < 500; index += 1) {
      kernel.createResampler(index % 2 === 0 ? 24_000 : 44_100, 16_000).close();
    }
    expect(kernel.memoryByteLength()).toBe(before);
  });

  it("refuses use after close", () => {
    const resampler = getMediaKernel().createResampler(8_000, 16_000);
    resampler.close();
    resampler.close();
    expect(() => resampler.processPcm16(new Int16Array(160))).toThrow(/closed/);
  });

  it("rejects rate pairs it cannot filter", () => {
    expect(() => getMediaKernel().createResampler(192_000, 8_000)).toThrow(RangeError);
    expect(() => getMediaKernel().createResampler(8_000.5, 16_000)).toThrow(RangeError);
    expect(() => getMediaKernel().createResampler(0, 16_000)).toThrow(RangeError);
  });
});

describe("browser loader", () => {
  afterAll(() => setMediaKernel(null));

  it("requires initialisation and then serves one shared kernel", async () => {
    setMediaKernel(null);
    expect(() => getBrowserKernel()).toThrow(/initMediaKernel/);
    const [first, second] = await Promise.all([initMediaKernel(), initMediaKernel()]);
    expect(first).toBe(second);
    expect(getBrowserKernel()).toBe(first);
  });
});
