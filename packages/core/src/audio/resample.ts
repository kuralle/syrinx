import { getMediaKernel, type KernelResampler } from "@kuralle-syrinx/media-wasm";

const ONE_SHOT_EDGE_SAMPLES = 96;

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

export function resamplePcm16(
  input: Int16Array,
  sourceSampleRateHz: number,
  targetSampleRateHz: number,
): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (sourceSampleRateHz === targetSampleRateHz) return input;

  const resampler = getMediaKernel().createResampler(sourceSampleRateHz, targetSampleRateHz);
  try {
    const divisor = gcd(sourceSampleRateHz, targetSampleRateHz);
    const down = sourceSampleRateHz / divisor;
    const padding = down * Math.ceil(ONE_SHOT_EDGE_SAMPLES / down);
    const padded = new Int16Array(input.length + 2 * padding);
    padded.fill(input[0]!, 0, padding);
    padded.set(input, padding);
    padded.fill(input[input.length - 1]!, padding + input.length);

    resampler.align();
    const start = (padding / down) * (targetSampleRateHz / divisor);
    const length = Math.max(1, Math.round((input.length * targetSampleRateHz) / sourceSampleRateHz));
    return resampler.processPcm16(padded).slice(start, start + length);
  } finally {
    resampler.close();
  }
}

export class StreamingPcm16Resampler {
  private kernel: KernelResampler | null = null;
  private closed = false;

  constructor(
    private readonly sourceSampleRateHz: number,
    private readonly targetSampleRateHz: number,
  ) {}

  process(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    if (this.sourceSampleRateHz === this.targetSampleRateHz) return input;
    return this.stream().processPcm16(input);
  }

  fromMuLaw(ulaw: Uint8Array): Uint8Array {
    return this.stream().ulawToPcm16Bytes(ulaw);
  }

  toMuLaw(pcm: Uint8Array): Uint8Array {
    return this.stream().pcm16BytesToUlaw(pcm);
  }

  fromALaw(alaw: Uint8Array): Uint8Array {
    return this.stream().alawToPcm16Bytes(alaw);
  }

  toALaw(pcm: Uint8Array): Uint8Array {
    return this.stream().pcm16BytesToAlaw(pcm);
  }

  flush(): Int16Array {
    return this.kernel?.flush() ?? new Int16Array(0);
  }

  reset(): void {
    this.kernel?.reset();
  }

  close(): void {
    this.closed = true;
    this.kernel?.close();
    this.kernel = null;
  }

  private stream(): KernelResampler {
    if (this.closed) throw new Error("resampler is closed");
    this.kernel ??= getMediaKernel().createResampler(this.sourceSampleRateHz, this.targetSampleRateHz);
    return this.kernel;
  }
}

export function streamingResampler(
  resamplers: Map<string, StreamingPcm16Resampler>,
  sourceSampleRateHz: number,
  targetSampleRateHz: number,
): StreamingPcm16Resampler {
  const key = `${String(sourceSampleRateHz)}->${String(targetSampleRateHz)}`;
  let resampler = resamplers.get(key);
  if (!resampler) {
    resampler = new StreamingPcm16Resampler(sourceSampleRateHz, targetSampleRateHz);
    resamplers.set(key, resampler);
  }
  return resampler;
}

export function closeStreamingResamplers(resamplers: Map<string, StreamingPcm16Resampler>): void {
  for (const resampler of resamplers.values()) resampler.close();
  resamplers.clear();
}

export function resamplePcm16Streaming(
  resamplers: Map<string, StreamingPcm16Resampler>,
  input: Int16Array,
  sourceSampleRateHz: number,
  targetSampleRateHz: number,
): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (sourceSampleRateHz === targetSampleRateHz) return input;
  return streamingResampler(resamplers, sourceSampleRateHz, targetSampleRateHz).process(input);
}
