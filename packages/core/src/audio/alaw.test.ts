import { describe, expect, it } from "vitest";
import { decodeALawToPcm16, encodePcm16ToALaw } from "./alaw.js";

const KNOWN_ENCODE: ReadonlyArray<readonly [number, number]> = [
  [0, 0xd5],
  [8, 0xd5],
  [16, 0xd4],
  [128, 0xdd],
  [256, 0xc5],
  [512, 0xf5],
  [1024, 0xe5],
  [2048, 0x95],
  [4096, 0x85],
  [8192, 0xb5],
  [16384, 0xa5],
  [-8, 0x55],
  [-128, 0x5d],
  [-1024, 0x65],
  [-8192, 0x35],
];

describe("A-law known values", () => {
  it.each(KNOWN_ENCODE)("encodes PCM %i to code %i and back within quantization", (pcm, alaw) => {
    const encoded = encodePcm16ToALaw(new Int16Array([pcm]));
    expect(encoded[0]).toBe(alaw);
    const tolerance = Math.max(16, Math.floor(Math.abs(pcm) / 16));
    expect(Math.abs(decodeALawToPcm16(encoded)[0]! - pcm)).toBeLessThanOrEqual(tolerance);
  });

  it("preserves sign for positive and negative codes", () => {
    const [positive, negative] = decodeALawToPcm16(new Uint8Array([0xa5, 0x25]));
    expect(positive).toBeGreaterThan(0);
    expect(negative).toBeLessThan(0);
  });
});
