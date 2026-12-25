import { describe, expect, it } from "vitest";
import { WsolaTimeStretch } from "./wsola.js";

const SR = 24_000;
const FREQ_HZ = 220;

function meanRisingZeroCrossingPeriod(samples: Int16Array): number {
  const crossings: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1]!;
    const cur = samples[i]!;
    if (prev < 0 && cur >= 0) {
      const frac = prev === cur ? 0 : prev / (prev - cur);
      crossings.push(i - 1 + frac);
    }
  }
  if (crossings.length < 2) {
    throw new Error(`too few zero-crossings: ${String(crossings.length)}`);
  }
  let sum = 0;
  for (let i = 1; i < crossings.length; i++) {
    sum += crossings[i]! - crossings[i - 1]!;
  }
  return sum / (crossings.length - 1);
}

function stretch(tempo: number, input: Int16Array, chunkSize = input.length): Int16Array {
  const s = new WsolaTimeStretch(tempo, SR);
  const samples: number[] = [];
  for (let i = 0; i < input.length; i += chunkSize) {
    samples.push(...s.process(input.subarray(i, i + chunkSize)));
  }
  samples.push(...s.flush());
  return Int16Array.from(samples);
}

describe("WsolaTimeStretch", () => {
  const input = Int16Array.from({ length: SR }, (_, i) => Math.round(16000 * Math.sin((2 * Math.PI * FREQ_HZ * i) / SR)));
  const frame = Math.round(0.03 * SR);

  it.each([0.9, 1.2])("length scaling: tempo=%s gives output ≈ input/tempo (±1 frame)", (tempo) => {
    expect(Math.abs(stretch(tempo, input).length - input.length / tempo)).toBeLessThanOrEqual(frame);
  });

  it("pitch preserved: tempo=0.9 zero-crossing period matches input within 5%", () => {
    const out = stretch(0.9, input);
    const skip = frame;
    const inPeriod = meanRisingZeroCrossingPeriod(input.subarray(skip, input.length - skip));
    const outPeriod = meanRisingZeroCrossingPeriod(out.subarray(skip, out.length - skip));
    const relErr = Math.abs(outPeriod - inPeriod) / inPeriod;
    expect(relErr).toBeLessThanOrEqual(0.05);
  });

  it("passthrough: tempo=1.0 returns input samples unchanged", () => {
    const s = new WsolaTimeStretch(1.0, SR);
    const out = s.process(input);
    expect(out).toBe(input);
    expect(s.flush()).toHaveLength(0);
  });

  it("streaming invariance: one chunk vs many small chunks → same total length (±1 frame)", () => {
    const one = stretch(0.9, input);
    const many = stretch(0.9, input, 64);
    expect(Math.abs(one.length - many.length)).toBeLessThanOrEqual(frame);
  });
});
