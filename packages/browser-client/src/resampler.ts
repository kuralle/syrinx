import { peekMediaKernel } from "@kuralle-syrinx/media-wasm/browser";
import type { KernelResampler } from "@kuralle-syrinx/media-wasm/kernel";

const KAISER_BETA = 5.65;
const MIN_TAPS = 16;

function besselI0(x: number): number {
  let term = 1;
  let sum = 1;
  for (let k = 1; k <= 32 && term > 1e-16 * sum; k += 1) {
    term *= (x * x) / (4 * k * k);
    sum += term;
  }
  return sum;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

class PolyphaseFir {
  private readonly up: number;
  private readonly down: number;
  private readonly rows: readonly Float64Array[];
  private history: Float32Array;
  private position = 0;

  constructor(fromSampleRateHz: number, toSampleRateHz: number) {
    const divisor = gcd(fromSampleRateHz, toSampleRateHz);
    this.up = toSampleRateHz / divisor;
    this.down = fromSampleRateHz / divisor;
    const passthrough = this.up === 1 && this.down === 1;
    const taps = passthrough ? 1 : Math.ceil(Math.max(MIN_TAPS, (MIN_TAPS * this.down) / this.up) / 4) * 4;
    const cutoff = this.down > this.up ? (0.43 * this.up) / this.down : 0.45;
    this.rows = Array.from({ length: this.up }, (_, phase) => {
      if (passthrough) return Float64Array.of(1);
      const center = taps / 2 - 1 + phase / this.up;
      const row = Float64Array.from({ length: taps }, (__, k) => {
        const x = k - center;
        const u = x / (taps / 2);
        const sinc = Math.abs(x) < 1e-9 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
        return (sinc * besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - u * u)))) / besselI0(KAISER_BETA);
      });
      const gain = row.reduce((total, value) => total + value, 0);
      return row.map((value) => value / gain);
    });
    this.history = new Float32Array(taps - 1);
  }

  processFloat32(input: Float32Array): Int16Array {
    return this.filter(input, 32_768);
  }

  processPcm16(input: Int16Array): Int16Array {
    return this.filter(input, 1);
  }

  reset(): void {
    this.history.fill(0);
    this.position = 0;
  }

  close(): void {
    this.reset();
  }

  private filter(input: Float32Array | Int16Array, scale: number): Int16Array {
    const held = this.history.length;
    const buffer = new Float32Array(held + input.length);
    buffer.set(this.history);
    for (let index = 0; index < input.length; index += 1) buffer[held + index] = input[index]! * scale;

    const end = input.length * this.up;
    const output = new Int16Array(this.position < end ? Math.ceil((end - this.position) / this.down) : 0);
    for (let index = 0; index < output.length; index += 1) {
      const start = Math.floor(this.position / this.up);
      const row = this.rows[this.position % this.up]!;
      let sample = 0;
      for (let k = 0; k < row.length; k += 1) sample += buffer[start + k]! * row[k]!;
      output[index] = Math.max(-32_768, Math.min(32_767, Math.round(sample)));
      this.position += this.down;
    }
    this.position -= end;
    this.history = buffer.slice(input.length);
    return output;
  }
}

export class BrowserAudioResampler {
  private readonly stream: KernelResampler | PolyphaseFir;

  constructor(
    readonly fromSampleRateHz: number,
    readonly toSampleRateHz: number,
  ) {
    for (const [name, value] of [
      ["fromSampleRateHz", fromSampleRateHz],
      ["toSampleRateHz", toSampleRateHz],
    ] as const) {
      if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive sample rate`);
    }
    this.stream =
      peekMediaKernel()?.createResampler(fromSampleRateHz, toSampleRateHz) ??
      new PolyphaseFir(fromSampleRateHz, toSampleRateHz);
  }

  process(input: Float32Array): Int16Array {
    return this.stream.processFloat32(input);
  }

  processPcm16(input: Int16Array): Int16Array {
    return this.stream.processPcm16(input);
  }

  reset(): void {
    this.stream.reset();
  }

  close(): void {
    this.stream.close();
  }
}
