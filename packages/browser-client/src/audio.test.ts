import { beforeAll, describe, expect, it } from "vitest";
import { encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { initMediaKernel, setMediaKernel } from "@kuralle-syrinx/media-wasm/browser";
import {
  BrowserAudioResampler,
  decodeBrowserAssistantAudio,
  encodeBrowserAudioEnvelopeFrame,
  encodeBrowserAudioFrame,
  float32ToPcm16,
  pcm16FrameSampleCount,
} from "./audio.js";

function tone(frequencyHz: number, sampleRateHz: number, length: number, amplitude = 0.5): Float32Array {
  return Float32Array.from({ length }, (_, i) => amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRateHz));
}

function rms(samples: Int16Array): number {
  return Math.sqrt(samples.reduce((total, sample) => total + sample * sample, 0) / samples.length);
}

function inBlocks(resampler: BrowserAudioResampler, input: Float32Array, sizes: readonly number[]): number[] {
  const output: number[] = [];
  for (let offset = 0, block = 0; offset < input.length; block += 1) {
    const size = sizes[block % sizes.length]!;
    for (const sample of resampler.process(input.subarray(offset, offset + size))) output.push(sample);
    offset += size;
  }
  return output;
}

describe.each([
  ["JavaScript fallback", async () => setMediaKernel(null)],
  ["WebAssembly kernel", async () => void (await initMediaKernel())],
])("BrowserAudioResampler on the %s", (_backend, prepare) => {
  beforeAll(prepare);

  it.each([
    [48_000, 16_000],
    [44_100, 16_000],
    [48_000, 8_000],
    [16_000, 48_000],
  ])("turns %i Hz blocks into exactly one second of %i Hz audio", (from, to) => {
    const output = inBlocks(new BrowserAudioResampler(from, to), new Float32Array(from), [128]);
    expect(output).toHaveLength(to);
  });

  it.each([
    [48_000, 16_000],
    [44_100, 16_000],
    [16_000, 48_000],
  ])("produces the same %i to %i Hz samples however the input is split", (from, to) => {
    const input = tone(440, from, 4_000);
    const whole = Array.from(new BrowserAudioResampler(from, to).process(input));
    expect(inBlocks(new BrowserAudioResampler(from, to), input, [1, 7, 128, 3, 311])).toEqual(whole);
  });

  it("keeps speech-band tones and removes content above the target Nyquist", () => {
    const passed = new BrowserAudioResampler(48_000, 16_000).process(tone(1_000, 48_000, 48_000)).subarray(320);
    const aliased = new BrowserAudioResampler(48_000, 16_000).process(tone(12_000, 48_000, 48_000)).subarray(320);

    expect(rms(passed)).toBeGreaterThan(11_500);
    expect(rms(passed)).toBeLessThan(11_700);
    expect(rms(aliased)).toBeLessThan(40);
  });

  it("saturates out-of-range input instead of wrapping", () => {
    const high = new BrowserAudioResampler(48_000, 16_000).process(new Float32Array(960).fill(1.5));
    const low = new BrowserAudioResampler(48_000, 16_000).process(new Float32Array(960).fill(-1.5));

    expect(new Set(high.subarray(64))).toEqual(new Set([32_767]));
    expect(new Set(low.subarray(64))).toEqual(new Set([-32_768]));
  });

  it("forgets earlier audio after reset", () => {
    const resampler = new BrowserAudioResampler(48_000, 16_000);
    resampler.process(new Float32Array(960).fill(0.9));
    resampler.reset();

    expect(new Set(resampler.process(new Float32Array(960)))).toEqual(new Set([0]));
  });
});

describe("browser audio frames", () => {
  it("rejects sample rates that are not positive integers", () => {
    expect(() => new BrowserAudioResampler(0, 16_000)).toThrow("fromSampleRateHz must be a positive sample rate");
    expect(() => new BrowserAudioResampler(48_000, 16_000.5)).toThrow("toSampleRateHz must be a positive sample rate");
  });

  it("encodes turn-scoped PCM16 JSON frames at the resampler's target rate", () => {
    const frame = encodeBrowserAudioFrame(new Float32Array(960).fill(0.25), new BrowserAudioResampler(48_000, 16_000), {
      contextId: "review-turn",
      sequence: 17,
    });
    const bytes = Buffer.from(frame.audio, "base64");

    expect(frame).toMatchObject({ type: "audio", contextId: "review-turn", sequence: 17, sampleRateHz: 16_000 });
    expect(bytes.byteLength).toBe(pcm16FrameSampleCount(16_000) * 2);
    expect(Math.abs(bytes.readInt16LE(bytes.byteLength - 2) - 8_192)).toBeLessThanOrEqual(2);
  });

  it("encodes turn-scoped binary envelope frames", () => {
    const frame = encodeBrowserAudioEnvelopeFrame(new Float32Array(480), new BrowserAudioResampler(48_000, 16_000), {
      turnEpoch: 6,
      sequence: 9,
    });
    const decoded = decodeBrowserAssistantAudio(frame, null, (epoch) => `turn-${String(epoch)}`);

    expect(decoded.metadata).toMatchObject({
      contextId: "turn-6",
      turnEpoch: 6,
      sampleRateHz: 16_000,
      sequence: 9,
      encoding: "pcm_s16le",
      channels: 1,
      durationMs: 10,
    });
    expect(decoded.data.byteLength).toBe(320);
  });

  it("clamps Float32 samples before PCM16 conversion", () => {
    expect(Array.from(float32ToPcm16(new Float32Array([-1.5, -1, 0, 1, 1.5])))).toEqual([
      -32768,
      -32768,
      0,
      32767,
      32767,
    ]);
  });

  it("decodes enveloped assistant audio before playback", () => {
    const encoded = encodeSyrinxAudioEnvelope({ sampleRateHz: 16000, sequence: 2 }, new Uint8Array([1, 2, 3, 4]));

    const decoded = decodeBrowserAssistantAudio(encoded);

    expect(new Uint8Array(decoded.data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(decoded.metadata).toMatchObject({ sampleRateHz: 16000, sequence: 2 });
  });

  it("refuses an encoding it cannot play instead of playing it as PCM", () => {
    const encoded = encodeSyrinxAudioEnvelope({ sampleRateHz: 8000, encoding: "mulaw" }, new Uint8Array(160));

    expect(() => decodeBrowserAssistantAudio(encoded)).toThrow("must be pcm_s16le or opus, got mulaw");
  });
});
