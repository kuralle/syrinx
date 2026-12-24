// SPDX-License-Identifier: MIT
//
// ITU-T G.711 A-law (PCMA). Pure TypedArray — Workers-safe (no Buffer/node:).
// Unit-verified against known A-law encode/decode values + round-trip fidelity.
// Unverified against a live carrier trunk negotiation.

const ALAW_CLIP = 32635;
const ALAW_BIAS = 0x55;

// Precomputed O(1) ITU-T G.711 A-law lookup tables (512 B decode, 64 KB encode).
const ALAW_DECODE_LUT = new Int16Array(256);
for (let i = 0; i < 256; i += 1) {
  const alaw = i ^ ALAW_BIAS;
  const positive = (alaw & 0x80) !== 0;
  const exponent = (alaw >> 4) & 0x07;
  const mantissa = alaw & 0x0f;
  const sample =
    exponent === 0
      ? (mantissa << 4) + 8
      : ((mantissa << 4) + 0x108) << (exponent - 1);
  ALAW_DECODE_LUT[i] = positive ? sample : -sample;
}

const ALAW_ENCODE_LUT = new Uint8Array(65536);
for (let raw = 0; raw < 65536; raw += 1) {
  const sample = raw >= 32768 ? raw - 65536 : raw;
  ALAW_ENCODE_LUT[raw] = encodeSampleSlow(sample);
}

export function decodeALawToPcm16(input: Uint8Array): Int16Array {
  const len = input.byteLength;
  const output = new Int16Array(len);
  for (let i = 0; i < len; i += 1) {
    output[i] = ALAW_DECODE_LUT[input[i]!]!;
  }
  return output;
}

export function encodePcm16ToALaw(input: Int16Array): Uint8Array {
  const len = input.length;
  const output = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    output[i] = ALAW_ENCODE_LUT[input[i]! & 0xffff]!;
  }
  return output;
}

function encodeSampleSlow(sample: number): number {
  // A-law: sign bit 0x80 = positive (opposite of μ-law).
  let sign = 0x80;
  let magnitude = sample;
  if (magnitude < 0) {
    sign = 0;
    magnitude = -magnitude;
  }
  if (magnitude > ALAW_CLIP) magnitude = ALAW_CLIP;

  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent -= 1;
  }
  const mantissa =
    exponent === 0
      ? (magnitude >> 4) & 0x0f
      : (magnitude >> (exponent + 3)) & 0x0f;
  return (sign | (exponent << 4) | mantissa) ^ ALAW_BIAS;
}
