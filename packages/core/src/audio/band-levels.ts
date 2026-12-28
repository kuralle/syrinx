const LOWEST_HZ = 200;
const HIGHEST_HZ = 3_400;
const BANDS = 8;
const RATIO = (HIGHEST_HZ / LOWEST_HZ) ** (1 / BANDS);
const Q = Math.sqrt(RATIO) / (RATIO - 1);
const SMOOTHING = 0.4;
const SILENCE_POWER = 100;

export const HOP_MS = 10;
export type Levels = Float32Array;

export class BandLevels {
  static readonly silence: Levels = new Float32Array(BANDS).fill(10 * Math.log10(2 * SILENCE_POWER));
  private readonly gain: number[] = [];
  private readonly feedback1: number[] = [];
  private readonly feedback2: number[] = [];
  private readonly y1 = new Float64Array(BANDS);
  private readonly y2 = new Float64Array(BANDS);
  private readonly sums = new Float64Array(BANDS);
  private readonly power = new Float64Array(BANDS).fill(SILENCE_POWER);
  private readonly samplesPerHop: number;
  private x1 = 0;
  private x2 = 0;
  private filled = 0;

  constructor(readonly sampleRateHz: number) {
    this.samplesPerHop = Math.round((sampleRateHz * HOP_MS) / 1_000);
    for (let band = 0; band < BANDS; band += 1) {
      const angle = (2 * Math.PI * LOWEST_HZ * RATIO ** (band + 0.5)) / sampleRateHz;
      const alpha = Math.sin(angle) / (2 * Q);
      this.gain.push(alpha / (1 + alpha));
      this.feedback1.push((2 * Math.cos(angle)) / (1 + alpha));
      this.feedback2.push((alpha - 1) / (1 + alpha));
    }
  }

  push(samples: Int16Array, onHop: (levels: Levels, loudnessDb: number) => void): void {
    for (const x of samples) {
      const input = x - this.x2;
      this.x2 = this.x1;
      this.x1 = x;
      for (let band = 0; band < BANDS; band += 1) {
        const y = this.gain[band]! * input + this.feedback1[band]! * this.y1[band]! + this.feedback2[band]! * this.y2[band]!;
        this.y2[band] = this.y1[band]!;
        this.y1[band] = y;
        this.sums[band]! += y * y;
      }
      this.filled += 1;
      if (this.filled < this.samplesPerHop) continue;
      const loudnessDb = 10 * Math.log10(Math.max(...this.sums) / this.samplesPerHop + SILENCE_POWER);
      onHop(this.finishHop(), loudnessDb);
    }
  }

  private finishHop(): Levels {
    const levels = new Float32Array(BANDS);
    for (let band = 0; band < BANDS; band += 1) {
      this.power[band] = this.power[band]! + SMOOTHING * (this.sums[band]! / this.samplesPerHop - this.power[band]!);
      levels[band] = 10 * Math.log10(this.power[band]! + SILENCE_POWER);
      this.sums[band] = 0;
    }
    this.filled = 0;
    return levels;
  }
}

export function likeness(a: readonly Levels[], b: readonly Levels[], offset: number): number {
  const meanA = new Float64Array(BANDS);
  const meanB = new Float64Array(BANDS);
  for (let hop = 0; hop < a.length; hop += 1) {
    for (let band = 0; band < BANDS; band += 1) {
      meanA[band]! += a[hop]![band]! / a.length;
      meanB[band]! += b[hop + offset]![band]! / a.length;
    }
  }
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let hop = 0; hop < a.length; hop += 1) {
    for (let band = 0; band < BANDS; band += 1) {
      const x = a[hop]![band]! - meanA[band]!;
      const y = b[hop + offset]![band]! - meanB[band]!;
      ab += x * y;
      aa += x * x;
      bb += y * y;
    }
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

export function louderBy(a: readonly Levels[], b: readonly Levels[], offset: number): number {
  const energy = (hops: readonly Levels[]): number =>
    hops.reduce((sum, levels) => levels.reduce((total, level) => total + 10 ** (level / 10), sum), 0);
  return 10 * Math.log10(energy(a) / energy(b.slice(offset, offset + a.length)));
}
