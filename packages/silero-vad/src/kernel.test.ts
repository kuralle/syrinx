import { describe, expect, it } from "vitest";
import { createSileroVadKernel } from "./index.js";
import { frames, goldenSegments, noise, speech } from "./__tests__/signals.js";

const ONNX_RUNTIME_PROBABILITIES = [
  0.0238286257, 0.0116021037, 0.757719636, 0.773470879, 0.702980995, 0.609445512,
  0.573513746, 0.822427034, 0.837441683, 0.903486609, 0.893603623, 0.929243207,
  0.798988283, 0.603075683, 0.400709391, 0.590169609, 0.389856428, 0.402581334,
  0.103073567, 0.271557152, 0.376433045, 0.172597677, 0.158726811, 0.909027934,
];
const TOLERANCE = 1e-4;

describe("SileroVadKernel", () => {
  it("matches the probabilities onnxruntime-node produced for the same frames, across a reset", () => {
    const kernel = createSileroVadKernel();
    const { beforeReset, afterReset } = goldenSegments();
    const actual = beforeReset.map((frame) => kernel.processPcm16(frame));
    kernel.reset();
    actual.push(...afterReset.map((frame) => kernel.processPcm16(frame)));

    expect(actual).toHaveLength(ONNX_RUNTIME_PROBABILITIES.length);
    const errors = actual.map((probability, i) => Math.abs(probability - ONNX_RUNTIME_PROBABILITIES[i]!));
    expect(Math.max(...errors)).toBeLessThan(TOLERANCE);
  });

  it("gives the same answer for PCM16 and float input", () => {
    const fromPcm = createSileroVadKernel();
    const fromFloat = createSileroVadKernel();
    for (const frame of frames(8, speech())) {
      expect(fromFloat.processFloat32(Float32Array.from(frame, (sample) => sample / 32768))).toBe(
        fromPcm.processPcm16(frame),
      );
    }
  });

  it("returns to its initial behaviour after reset", () => {
    const kernel = createSileroVadKernel();
    const run = (): number[] => frames(8, speech()).map((frame) => kernel.processPcm16(frame));
    const first = run();
    expect(run()).not.toEqual(first);
    kernel.reset();
    expect(run()).toEqual(first);
  });

  it("keeps concurrent sessions isolated", () => {
    const alone = createSileroVadKernel();
    const expected = frames(12, speech()).map((frame) => alone.processPcm16(frame));

    const session = createSileroVadKernel();
    const neighbour = createSileroVadKernel();
    const interference = frames(12, noise(3));
    const actual = frames(12, speech()).map((frame, i) => {
      neighbour.processPcm16(interference[i]!);
      return session.processPcm16(frame);
    });
    expect(actual).toEqual(expected);
  });

  it("rejects a window of the wrong size", () => {
    expect(() => createSileroVadKernel().processPcm16(new Int16Array(160))).toThrow(RangeError);
    expect(() => createSileroVadKernel().processFloat32(new Float32Array(1024))).toThrow(RangeError);
  });
});
