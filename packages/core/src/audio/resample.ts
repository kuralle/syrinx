// SPDX-License-Identifier: MIT

// Windowed-sinc FIR low-pass filter for anti-alias downsampling.
// Hann window, 127 taps — gives ~44 dB min stopband attenuation, sufficient for
// the ≥40 dB alias-suppression requirement (F3).
// Because the Hann-windowed sinc kernel is symmetric (h[half - d] === h[half + d])
// and h[0] === h[126] === 0, interior samples use a branchless symmetric-folded
// convolution (62 fused add+mul pairs + center tap instead of 127 bounds-checked taps).
const FIR_TAPS = 127;

function buildLowPassFir(cutoffNormalized: number): Float64Array {
  // cutoffNormalized: fraction of the source sample rate (0 = DC, 0.5 = Nyquist).
  const M = FIR_TAPS - 1; // filter order (126 for 127 taps)
  const h = new Float64Array(FIR_TAPS);
  let sum = 0;
  for (let n = 0; n < FIR_TAPS; n += 1) {
    const delay = n - M / 2; // centered delay: -63..0..63
    const sinc =
      delay === 0
        ? 2 * cutoffNormalized
        : Math.sin(2 * Math.PI * cutoffNormalized * delay) / (Math.PI * delay);
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / M);
    h[n] = sinc * hann;
    sum += h[n]!;
  }
  // Normalize for unity DC gain.
  for (let n = 0; n < FIR_TAPS; n += 1) {
    h[n]! /= sum;
  }
  return h;
}

// The FIR depends only on the (source,target) rate pair via its cutoff, which is
// constant per connection. Cache the kernel instead of rebuilding 127 sinc·Hann
// taps on every call.
const firCache = new Map<number, Float64Array>();

function getLowPassFir(cutoffNormalized: number): Float64Array {
  const key = Math.round(cutoffNormalized * 1e6);
  let fir = firCache.get(key);
  if (fir === undefined) {
    fir = buildLowPassFir(cutoffNormalized);
    firCache.set(key, fir);
  }
  return fir;
}

/**
 * Evaluate the symmetric 127-tap FIR centered at decimated output indices
 * `m ∈ [startOutput, endOutput)` and write into `output[0 .. endOutput - startOutput)`.
 *
 * Uses a branchless symmetric-folded inner loop for all interior positions
 * (`n0 >= halfTaps && n0 + halfTaps < inputLength`), cutting multiply count
 * in half (63 vs 127) and eliminating per-tap bounds checks.
 */
function firDecimateRange(
  input: Int16Array,
  inputLength: number,
  startOutput: number,
  endOutput: number,
  ratio: number,
  fir: Float64Array,
): Int16Array {
  const outCount = Math.max(0, endOutput - startOutput);
  const output = new Int16Array(outCount);
  if (outCount === 0) return output;

  const M = fir.length;
  const half = M >> 1; // 63
  const maxInteriorN0 = inputLength - 1 - half;
  const centerCoeff = fir[half]!;
  // Active symmetric radius: Hann window has fir[0] === fir[126] === 0, so d=1..half-1 (1..62).
  const activeRadius = half - 1;

  for (let m = startOutput; m < endOutput; m += 1) {
    const n0 = Math.round(m * ratio);
    let acc: number;

    if (n0 >= half && n0 <= maxInteriorN0) {
      // Fast path: branchless symmetric-folded 4x-unrolled inner loop.
      // Because fir[half - d] === fir[half + d], pair x[n0 - d] + x[n0 + d].
      acc = centerCoeff * input[n0]!;
      let d = 1;
      for (; d <= activeRadius - 3; d += 4) {
        acc +=
          fir[half - d]! * (input[n0 - d]! + input[n0 + d]!) +
          fir[half - d - 1]! * (input[n0 - d - 1]! + input[n0 + d + 1]!) +
          fir[half - d - 2]! * (input[n0 - d - 2]! + input[n0 + d + 2]!) +
          fir[half - d - 3]! * (input[n0 - d - 3]! + input[n0 + d + 3]!);
      }
      for (; d <= activeRadius; d += 1) {
        acc += fir[half - d]! * (input[n0 - d]! + input[n0 + d]!);
      }
    } else {
      // Boundary path: clamp tap range once per output sample (no inner-loop branch).
      const kMin = Math.max(0, n0 + half - (inputLength - 1));
      const kMax = Math.min(M - 1, n0 + half);
      acc = 0;
      const base = n0 + half;
      for (let k = kMin; k <= kMax; k += 1) {
        acc += fir[k]! * input[base - k]!;
      }
    }

    const rounded = Math.round(acc);
    output[m - startOutput] = rounded < -32768 ? -32768 : rounded > 32767 ? 32767 : rounded;
  }

  return output;
}

function linearInterpolate(input: Int16Array, outputLength: number, ratio: number): Int16Array {
  const len = input.length;
  const output = new Int16Array(outputLength);

  // Fast path: exact 2x upsampling (e.g. 8kHz -> 16kHz telephony inbound, 24kHz -> 48kHz).
  if (ratio === 0.5 && outputLength === len * 2) {
    const last = len - 1;
    for (let i = 0; i < last; i += 1) {
      const a = input[i]!;
      const b = input[i + 1]!;
      const outIdx = i << 1;
      output[outIdx] = a;
      output[outIdx + 1] = Math.round((a + b) * 0.5);
    }
    const lastSample = input[last]!;
    output[last << 1] = lastSample;
    output[(last << 1) + 1] = lastSample;
    return output;
  }

  const lastIdx = len - 1;
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const lo = pos | 0;
    const hi = lo < lastIdx ? lo + 1 : lastIdx;
    const frac = pos - lo;
    output[i] = Math.round(input[lo]! * (1 - frac) + input[hi]! * frac);
  }
  return output;
}

function outputLengthFor(inputLength: number, sourceSampleRateHz: number, targetSampleRateHz: number): number {
  return Math.max(1, Math.round((inputLength * targetSampleRateHz) / sourceSampleRateHz));
}

export function resamplePcm16(
  input: Int16Array,
  sourceSampleRateHz: number,
  targetSampleRateHz: number,
): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (sourceSampleRateHz === targetSampleRateHz) return input;

  const outputLength = outputLengthFor(input.length, sourceSampleRateHz, targetSampleRateHz);
  const ratio = sourceSampleRateHz / targetSampleRateHz;

  if (ratio <= 1) {
    return linearInterpolate(input, outputLength, ratio);
  }

  const cutoffNormalized = (0.45 * targetSampleRateHz) / sourceSampleRateHz;
  const fir = getLowPassFir(cutoffNormalized);
  return firDecimateRange(input, input.length, 0, outputLength, ratio, fir);
}

export class StreamingPcm16Resampler {
  private readonly historyBuf = new Int16Array(FIR_TAPS - 1);
  private historyLength = 0;
  private scratch = new Int16Array(FIR_TAPS - 1 + 960);
  private readonly ratio: number;
  private readonly fir: Float64Array | null;
  private readonly sourceSampleRateHz: number;
  private readonly targetSampleRateHz: number;

  constructor(sourceSampleRateHz: number, targetSampleRateHz: number) {
    this.sourceSampleRateHz = sourceSampleRateHz;
    this.targetSampleRateHz = targetSampleRateHz;
    this.ratio = sourceSampleRateHz / targetSampleRateHz;
    if (this.ratio > 1) {
      const cutoffNormalized = (0.45 * targetSampleRateHz) / sourceSampleRateHz;
      this.fir = getLowPassFir(cutoffNormalized);
    } else {
      this.fir = null;
    }
  }

  process(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    if (this.sourceSampleRateHz === this.targetSampleRateHz) return input;

    if (this.ratio <= 1 || this.fir === null) {
      const outputLength = outputLengthFor(input.length, this.sourceSampleRateHz, this.targetSampleRateHz);
      return linearInterpolate(input, outputLength, this.ratio);
    }

    const histLen = this.historyLength;
    const totalLen = histLen + input.length;
    if (this.scratch.length < totalLen) {
      this.scratch = new Int16Array(totalLen);
    }
    const combined = this.scratch;
    if (histLen > 0) {
      combined.set(this.historyBuf.subarray(0, histLen), 0);
    }
    combined.set(input, histLen);

    const fullOutputLength = outputLengthFor(totalLen, this.sourceSampleRateHz, this.targetSampleRateHz);
    let firstNewOutput = 0;
    if (histLen > 0) {
      // Compute firstNewOutput directly without filtering discarded history samples.
      firstNewOutput = Math.max(0, Math.floor((histLen - 0.5) / this.ratio));
      while (firstNewOutput < fullOutputLength && Math.round(firstNewOutput * this.ratio) < histLen) {
        firstNewOutput += 1;
      }
    }

    const output = firDecimateRange(
      combined,
      totalLen,
      firstNewOutput,
      fullOutputLength,
      this.ratio,
      this.fir,
    );

    const keepHistory = Math.min(FIR_TAPS - 1, totalLen);
    this.historyBuf.set(combined.subarray(totalLen - keepHistory, totalLen), 0);
    this.historyLength = keepHistory;
    return output;
  }
}

export function resamplePcm16Streaming(
  resamplers: Map<string, StreamingPcm16Resampler>,
  input: Int16Array,
  sourceSampleRateHz: number,
  targetSampleRateHz: number,
): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (sourceSampleRateHz === targetSampleRateHz) return input;
  const key = `${String(sourceSampleRateHz)}->${String(targetSampleRateHz)}`;
  let resampler = resamplers.get(key);
  if (!resampler) {
    resampler = new StreamingPcm16Resampler(sourceSampleRateHz, targetSampleRateHz);
    resamplers.set(key, resampler);
  }
  return resampler.process(input);
}
