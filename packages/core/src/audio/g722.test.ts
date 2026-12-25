import { describe, expect, it } from "vitest";
import {
  createG722DecoderState,
  createG722EncoderState,
  decodeG722,
  encodeG722,
  G722_SAMPLE_RATE_HZ,
} from "./g722.js";

function snrDb(original: Int16Array, recovered: Int16Array, delay = 0): number {
  let signal = 0;
  let noise = 0;
  const start = 320;
  const end = Math.min(original.length, recovered.length - delay) - 8;
  for (let i = start; i < end; i += 1) {
    const o = original[i]!;
    const r = recovered[i + delay]!;
    const e = o - r;
    signal += o * o;
    noise += e * e;
  }
  if (noise === 0) return Infinity;
  if (signal === 0) return 0;
  return 10 * Math.log10(signal / noise);
}

const QMF_GROUP_DELAY = 22;

function sine(hz: number, seconds: number, amp = 8000): Int16Array {
  const length = Math.round(G722_SAMPLE_RATE_HZ * seconds) & ~1;
  return Int16Array.from({ length }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * hz * i) / G722_SAMPLE_RATE_HZ)));
}

function codec(): { encode: (pcm: Int16Array) => Uint8Array; roundTrip: (pcm: Int16Array) => Int16Array } {
  const enc = createG722EncoderState();
  const dec = createG722DecoderState();
  return {
    encode: (pcm) => encodeG722(enc, pcm),
    roundTrip: (pcm) => decodeG722(dec, encodeG722(enc, pcm)),
  };
}

describe("G.722 API shape", () => {
  it("runs at 16000 Hz with two samples per byte in each direction", () => {
    expect(G722_SAMPLE_RATE_HZ).toBe(16_000);
    expect(codec().encode(new Int16Array(320)).length).toBe(160);
    expect(codec().roundTrip(sine(1000, 0.02)).length).toBe(320);
  });

  it("holds an odd trailing sample for the next encode call", () => {
    const { encode } = codec();
    expect(encode(new Int16Array([100, 200, 300])).length).toBe(1);
    expect(encode(new Int16Array([400])).length).toBe(1);
  });
});

describe("G.722 round-trip (spec-implemented, NOT ITU-vector-certified)", () => {
  it("round-trips silence near zero after QMF settle", () => {
    const { roundTrip } = codec();
    roundTrip(new Int16Array(480));
    for (const sample of roundTrip(new Int16Array(320))) expect(Math.abs(sample)).toBeLessThanOrEqual(64);
  });

  it("round-trips 1 kHz tone with SNR ≥ 20 dB (after settle + QMF delay)", () => {
    const pcm = sine(1000, 0.25, 10000);
    expect(snrDb(pcm, codec().roundTrip(pcm), QMF_GROUP_DELAY)).toBeGreaterThanOrEqual(20);
  });

  it("round-trips multi-tone speech-like signal with SNR ≥ 18 dB", () => {
    const tones = [sine(300, 0.1, 6000), sine(900, 0.1, 4000), sine(1800, 0.1, 2500), sine(3200, 0.1, 1500)];
    const pcm = tones[0]!.map((_, i) => tones.reduce((sum, tone) => sum + tone[i]!, 0));
    expect(snrDb(pcm, codec().roundTrip(pcm), QMF_GROUP_DELAY)).toBeGreaterThanOrEqual(18);
  });

  it("preserves sign of a positive then negative burst (aligned by QMF delay)", () => {
    const { roundTrip } = codec();
    roundTrip(new Int16Array(640));
    const middle = 160 + QMF_GROUP_DELAY;
    expect(roundTrip(new Int16Array(320).fill(8000))[middle]!).toBeGreaterThan(0);
    expect(roundTrip(new Int16Array(320).fill(-8000))[middle]!).toBeLessThan(0);
  });

  it("encoder is deterministic for a fixed impulse train", () => {
    const pcm = new Int16Array(64);
    pcm[0] = 10000;
    pcm[1] = -10000;
    pcm[16] = 5000;
    const encoded = codec().encode(pcm);
    expect(encoded).toEqual(codec().encode(pcm));
    expect(encoded.some((byte) => byte !== 0)).toBe(true);
  });
});
