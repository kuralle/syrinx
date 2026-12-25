import { describe, expect, it } from "vitest";
import { pcm16BytesToSamples, pcm16SamplesToBytes, bigEndianPcm16BytesToSamples, pcm16SamplesToBigEndianBytes } from "./pcm.js";
import { decodeMuLawToPcm16, encodePcm16ToMuLaw } from "./mulaw.js";
import { decodeALawToPcm16, encodePcm16ToALaw } from "./alaw.js";
import { resamplePcm16, resamplePcm16Streaming, StreamingPcm16Resampler } from "./resample.js";

describe("pcm16BytesToSamples (little-endian)", () => {
  it("decodes a known LE byte sequence", () => {
    const bytes = new Uint8Array([0x01, 0x00, 0xff, 0x7f, 0x00, 0x80]);
    const samples = pcm16BytesToSamples(bytes);
    expect(samples[0]).toBe(1);
    expect(samples[1]).toBe(32767);
    expect(samples[2]).toBe(-32768);
  });

  it("throws on odd byte length", () => {
    expect(() => pcm16BytesToSamples(new Uint8Array(3))).toThrow(/even/);
  });

  it("round-trips through pcm16SamplesToBytes", () => {
    const original = new Int16Array([0, 1, -1, 32767, -32768, 1000, -1000]);
    const bytes = pcm16SamplesToBytes(original);
    const recovered = pcm16BytesToSamples(bytes);
    expect(Array.from(recovered)).toEqual(Array.from(original));
  });
});

describe("PCM16 conversions return memory the caller owns", () => {
  it("pcm16BytesToSamples: changing the result does not change the input, at any byte offset", () => {
    for (const offset of [0, 1, 2, 3]) {
      const backing = new Uint8Array(offset + 4);
      backing.set([0x34, 0x12, 0xcc, 0xff], offset);
      const samples = pcm16BytesToSamples(backing.subarray(offset));
      expect(Array.from(samples)).toEqual([0x1234, -52]);
      samples.fill(0);
      expect(Array.from(backing.subarray(offset))).toEqual([0x34, 0x12, 0xcc, 0xff]);
    }
  });

  it("pcm16SamplesToBytes: changing the result does not change the input", () => {
    const backing = new Int16Array([7, 0x1234, -52, 7]);
    const bytes = pcm16SamplesToBytes(backing.subarray(1, 3));
    expect(Array.from(bytes)).toEqual([0x34, 0x12, 0xcc, 0xff]);
    expect(bytes.buffer.byteLength).toBe(4);
    bytes.fill(0);
    expect(Array.from(backing)).toEqual([7, 0x1234, -52, 7]);
  });
});

describe("pcm16SamplesToBytes (little-endian)", () => {
  it("encodes a known sample sequence to LE bytes", () => {
    const samples = new Int16Array([1, 32767, -32768]);
    const bytes = pcm16SamplesToBytes(samples);
    expect(bytes[0]).toBe(0x01);
    expect(bytes[1]).toBe(0x00);
    expect(bytes[2]).toBe(0xff);
    expect(bytes[3]).toBe(0x7f);
    expect(bytes[4]).toBe(0x00);
    expect(bytes[5]).toBe(0x80);
  });
});

describe("bigEndianPcm16BytesToSamples", () => {
  it("decodes a known BE byte sequence", () => {
    const bytes = new Uint8Array([0x00, 0x01, 0x7f, 0xff, 0x80, 0x00]);
    const samples = bigEndianPcm16BytesToSamples(bytes);
    expect(samples[0]).toBe(1);
    expect(samples[1]).toBe(32767);
    expect(samples[2]).toBe(-32768);
  });

  it("throws on odd byte length", () => {
    expect(() => bigEndianPcm16BytesToSamples(new Uint8Array(3))).toThrow(/even/);
  });

  it("round-trips through pcm16SamplesToBigEndianBytes", () => {
    const original = new Int16Array([0, 1, -1, 32767, -32768, 1000]);
    const bytes = pcm16SamplesToBigEndianBytes(original);
    const recovered = bigEndianPcm16BytesToSamples(bytes);
    expect(Array.from(recovered)).toEqual(Array.from(original));
  });
});

describe("LE vs BE byte order", () => {
  it("produces distinct byte sequences for the same samples", () => {
    const samples = new Int16Array([256]);
    const le = pcm16SamplesToBytes(samples);
    const be = pcm16SamplesToBigEndianBytes(samples);
    expect(le[0]).not.toBe(be[0]);
  });

  it("LE bytes decoded as BE yield wrong values and vice versa", () => {
    const samples = new Int16Array([1000, -500]);
    const leBytes = pcm16SamplesToBytes(samples);
    const beBytes = pcm16SamplesToBigEndianBytes(samples);
    const mismatch = bigEndianPcm16BytesToSamples(leBytes);
    expect(mismatch[0]).not.toBe(1000);
    const mismatch2 = pcm16BytesToSamples(beBytes);
    expect(mismatch2[0]).not.toBe(1000);
  });
});

describe("μ-law round-trip", () => {
  it("round-trips silence to near zero", () => {
    const silence = new Int16Array(160);
    const encoded = encodePcm16ToMuLaw(silence);
    const decoded = decodeMuLawToPcm16(encoded);
    for (let i = 0; i < decoded.length; i += 1) {
      expect(Math.abs(decoded[i]!)).toBeLessThanOrEqual(8);
    }
  });

  it("round-trips a sine wave within μ-law quantization tolerance", () => {
    const N = 160;
    const input = new Int16Array(N);
    for (let i = 0; i < N; i += 1) {
      input[i] = Math.round(16000 * Math.sin((2 * Math.PI * 1000 * i) / 8000));
    }
    const encoded = encodePcm16ToMuLaw(input);
    expect(encoded.length).toBe(N);
    const decoded = decodeMuLawToPcm16(encoded);
    for (let i = 0; i < N; i += 1) {
      expect(Math.abs(decoded[i]! - input[i]!)).toBeLessThanOrEqual(1638);
    }
  });

  it("preserves sign correctly", () => {
    const positive = new Int16Array([10000]);
    const negative = new Int16Array([-10000]);
    const decPos = decodeMuLawToPcm16(encodePcm16ToMuLaw(positive));
    const decNeg = decodeMuLawToPcm16(encodePcm16ToMuLaw(negative));
    expect(decPos[0]).toBeGreaterThan(0);
    expect(decNeg[0]).toBeLessThan(0);
  });
});

function tone(frequencyHz: number, sampleRateHz: number, length: number, amplitude = 10_000): Int16Array {
  return Int16Array.from({ length }, (_, index) =>
    Math.round(amplitude * Math.sin((2 * Math.PI * frequencyHz * index) / sampleRateHz)),
  );
}

function programme(length: number): Int16Array {
  let state = 7;
  return Int16Array.from({ length }, () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return (state >>> 17) - 16_384;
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

function chunked(input: Int16Array, sizes: readonly number[], run: (chunk: Int16Array) => Int16Array): number[] {
  const output: number[] = [];
  let offset = 0;
  for (let turn = 0; offset < input.length; turn += 1) {
    const end = Math.min(input.length, offset + sizes[turn % sizes.length]!);
    output.push(...run(input.subarray(offset, end)));
    offset = end;
  }
  return output;
}

describe("resamplePcm16", () => {
  it("returns the same reference when rates are equal", () => {
    const input = new Int16Array([100, 200, 300]);
    expect(resamplePcm16(input, 16_000, 16_000)).toBe(input);
  });

  it("returns an empty array for empty input", () => {
    expect(resamplePcm16(new Int16Array(0), 16_000, 8_000).length).toBe(0);
  });

  it.each([
    [80, 8_000, 16_000, 160],
    [160, 16_000, 8_000, 80],
    [240, 24_000, 8_000, 80],
    [480, 48_000, 16_000, 160],
    [441, 44_100, 16_000, 160],
    [100, 16_000, 24_000, 150],
    [1, 24_000, 8_000, 1],
  ])("keeps duration: %i samples from %i Hz to %i Hz gives %i", (length, sourceHz, targetHz, expected) => {
    expect(resamplePcm16(new Int16Array(length), sourceHz, targetHz).length).toBe(expected);
  });

  it.each([
    [8_000, 16_000],
    [16_000, 24_000],
  ])("adds no delay to a one-shot %i -> %i conversion", (sourceHz, targetHz) => {
    const output = resamplePcm16(tone(500, sourceHz, sourceHz / 10), sourceHz, targetHz);
    const expected = tone(500, targetHz, output.length);
    for (let index = 40; index < output.length - 40; index += 1) {
      expect(Math.abs(output[index]! - expected[index]!)).toBeLessThanOrEqual(12);
    }
  });

  it.each([
    [8_000, 16_000],
    [16_000, 8_000],
    [24_000, 16_000],
  ])("holds a DC level up to both edges for %i -> %i, so a looped bed has no seam", (sourceHz, targetHz) => {
    for (const sample of resamplePcm16(new Int16Array(640).fill(10_000), sourceHz, targetHz)) {
      expect(Math.abs(sample - 10_000)).toBeLessThanOrEqual(10);
    }
  });

  it("attenuates a 7 kHz alias by at least 60 dB when decimating 16 kHz to 8 kHz", () => {
    const output = resamplePcm16(tone(7_000, 16_000, 16_000, 20_000), 16_000, 8_000).subarray(2_000, 6_000);
    expect(20 * Math.log10(20_000 / Math.max(1e-9, amplitudeAt(output, 1_000, 8_000)))).toBeGreaterThanOrEqual(60);
  });
});

describe("StreamingPcm16Resampler", () => {
  it.each([
    [24_000, 8_000],
    [8_000, 16_000],
    [48_000, 16_000],
    [24_000, 16_000],
  ])("gives identical samples whole or in prime-sized chunks for %i -> %i (AUD-007)", (sourceHz, targetHz) => {
    const input = programme(12_000);
    const streaming = new StreamingPcm16Resampler(sourceHz, targetHz);
    const pieces = chunked(input, [13, 37, 53, 97, 173, 29, 1, 2], (chunk) => streaming.process(chunk));
    const whole = new StreamingPcm16Resampler(sourceHz, targetHz);
    expect(pieces).toEqual(Array.from(whole.process(input)));
    streaming.close();
    whole.close();
  });

  it("drains the held tail on flush and then starts from silence", () => {
    const resampler = new StreamingPcm16Resampler(24_000, 8_000);
    const input = programme(480);
    const first = resampler.process(input);
    expect(resampler.flush().length).toBeGreaterThan(0);
    expect(resampler.process(input)).toEqual(first);
    resampler.close();
  });

  it("forgets its history on reset", () => {
    const resampler = new StreamingPcm16Resampler(16_000, 8_000);
    const input = programme(320);
    const first = resampler.process(input);
    expect(resampler.process(input)).not.toEqual(first);
    resampler.reset();
    expect(resampler.process(input)).toEqual(first);
    resampler.close();
  });

  it("refuses use after close", () => {
    const resampler = new StreamingPcm16Resampler(24_000, 8_000);
    resampler.close();
    expect(() => resampler.process(new Int16Array(480))).toThrow(/closed/);
  });

  it.each([
    ["μ-law", encodePcm16ToMuLaw, decodeMuLawToPcm16],
    ["A-law", encodePcm16ToALaw, decodeALawToPcm16],
  ])("converts %s telephony frames the same as separate codec and resample steps", (law, encode, decode) => {
    const frame = encode(programme(160));
    const fused = new StreamingPcm16Resampler(8_000, 16_000);
    const separate = new StreamingPcm16Resampler(8_000, 16_000);
    const inbound = law === "μ-law" ? fused.fromMuLaw(frame) : fused.fromALaw(frame);
    expect(inbound).toEqual(pcm16SamplesToBytes(separate.process(decode(frame))));

    const wide = programme(480);
    const fusedDown = new StreamingPcm16Resampler(24_000, 8_000);
    const separateDown = new StreamingPcm16Resampler(24_000, 8_000);
    const bytes = pcm16SamplesToBytes(wide);
    const outbound = law === "μ-law" ? fusedDown.toMuLaw(bytes) : fusedDown.toALaw(bytes);
    expect(outbound).toEqual(encode(separateDown.process(wide)));
    for (const resampler of [fused, separate, fusedDown, separateDown]) resampler.close();
  });
});

describe("resamplePcm16Streaming", () => {
  it("keeps one continuous stream per rate pair", () => {
    const resamplers = new Map<string, StreamingPcm16Resampler>();
    const input = programme(960);
    const split = [
      ...resamplePcm16Streaming(resamplers, input.subarray(0, 480), 24_000, 8_000),
      ...resamplePcm16Streaming(resamplers, input.subarray(480), 24_000, 8_000),
    ];
    resamplePcm16Streaming(resamplers, input, 16_000, 8_000);
    expect(split).toEqual(Array.from(new StreamingPcm16Resampler(24_000, 8_000).process(input)));
    expect([...resamplers.keys()]).toEqual(["24000->8000", "16000->8000"]);
  });
});
