// SPDX-License-Identifier: MIT

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

// Precomputed O(1) ITU-T G.711 μ-law lookup tables:
//   - MULAW_DECODE_LUT: 256 Int16 entries (512 bytes)
//   - MULAW_ENCODE_LUT: 65,536 Uint8 entries (64 KB), indexed by (sample & 0xffff)
const MULAW_DECODE_LUT = new Int16Array(256);
for (let i = 0; i < 256; i += 1) {
  const ulaw = (~i) & 0xff;
  const sign = ulaw & 0x80;
  const exponent = (ulaw >> 4) & 0x07;
  const mantissa = ulaw & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  MULAW_DECODE_LUT[i] = sign ? -sample : sample;
}

const MULAW_ENCODE_LUT = new Uint8Array(65536);
for (let raw = 0; raw < 65536; raw += 1) {
  const sample = raw >= 32768 ? raw - 65536 : raw;
  MULAW_ENCODE_LUT[raw] = encodeSampleSlow(sample);
}

export function decodeMuLawToPcm16(input: Uint8Array): Int16Array {
  const len = input.byteLength;
  const output = new Int16Array(len);
  for (let i = 0; i < len; i += 1) {
    output[i] = MULAW_DECODE_LUT[input[i]!]!;
  }
  return output;
}

export function encodePcm16ToMuLaw(input: Int16Array): Uint8Array {
  const len = input.length;
  const output = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    output[i] = MULAW_ENCODE_LUT[input[i]! & 0xffff]!;
  }
  return output;
}

function encodeSampleSlow(sample: number): number {
  let sign = 0;
  let magnitude = sample;
  if (magnitude < 0) {
    sign = 0x80;
    magnitude = -magnitude;
  }
  magnitude = Math.min(magnitude, MULAW_CLIP) + MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}
