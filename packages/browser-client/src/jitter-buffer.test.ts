import { describe, expect, it } from "vitest";
import { AudioJitterBuffer } from "./audio.js";
import { FakeParam } from "./test-helpers.js";

function createPlayer() {
  const converted: number[][] = [];
  const context = {
    currentTime: 0,
    destination: {},
    createBuffer: (_channels: number, length: number, sampleRate: number) => ({
      duration: length / sampleRate,
      copyToChannel: (data: Float32Array) => void converted.push([...data]),
    }),
    createGain: () => ({ gain: new FakeParam(), connect: () => undefined }),
    createBufferSource: () => ({ connect: () => undefined, start: () => undefined, stop: () => undefined }),
  };
  const buffer = new AudioJitterBuffer(context as unknown as AudioContext, { sampleRateHz: 16000, targetBufferMs: 100 });
  const enqueue = (contextId: string, durationMs = 20): void =>
    buffer.enqueue(new Int16Array(durationMs * 16).fill(1000).buffer, contextId);
  return { context, buffer, converted, enqueue };
}

describe("AudioJitterBuffer", () => {
  it.each([
    ["the first frame after the target buffer delay", 1, [20], [120]],
    ["consecutive frames contiguously", 1, [20, 20, 20], [120, 140, 160]],
    ["frames of different lengths back to back", 0, [10, 20], [110, 130]],
  ])("schedules %s", (_case, now, frames, buffered) => {
    const { context, buffer, enqueue } = createPlayer();
    context.currentTime = now;
    frames.forEach((durationMs, i) => {
      enqueue("ctx", durationMs);
      expect(buffer.bufferedDurationMs).toBeCloseTo(buffered[i]!, 5);
    });
  });

  it("reports played-out ms clamped to the scheduled window (heard clock)", () => {
    const { context, buffer, enqueue } = createPlayer();
    context.currentTime = 1;
    enqueue("ctx");
    expect(buffer.playedOutMs("ctx")).toBe(0);
    expect(buffer.isPlayoutComplete("ctx")).toBe(false);

    context.currentTime = 1.11;
    expect(buffer.playedOutMs("ctx")).toBeCloseTo(10, 5);

    context.currentTime = 1.2;
    expect(buffer.playedOutMs("ctx")).toBeCloseTo(20, 5);
    expect(buffer.isPlayoutComplete("ctx")).toBe(true);
    expect(buffer.playedOutMs("nope")).toBe(0);
  });

  it("tracks active contexts and clears only the one named", () => {
    const { buffer, enqueue } = createPlayer();
    for (const contextId of ["context-1", "context-2", "context-1"]) enqueue(contextId);
    expect(buffer.activeContextIds).toEqual(["context-1", "context-2"]);
    buffer.clear("context-1");
    expect(buffer.activeContextIds).toEqual(["context-2"]);
  });

  it.each([
    ["its only context soon after", ["assistant"], "assistant", 1.05],
    ["its only context much later", ["assistant"], "assistant", 8],
    ["every context", ["context-1", "context-2"], undefined, 2],
  ])("starts from a fresh baseline after clearing %s", (_case, contextIds, cleared, resumeAt) => {
    const { context, buffer, enqueue } = createPlayer();
    context.currentTime = 1;
    for (let i = 0; i < 50; i += 1) enqueue(contextIds[i % contextIds.length]!);
    expect(buffer.activeContextIds).toEqual(contextIds);
    expect(buffer.bufferedDurationMs).toBeGreaterThan(1000);

    buffer.clear(cleared);
    expect(buffer.activeContextIds).toEqual([]);
    expect(buffer.bufferedDurationMs).toBe(0);

    context.currentTime = resumeAt;
    enqueue("next-context");
    expect(buffer.bufferedDurationMs).toBeCloseTo(120, 5);
  });

  it("forgets how much of a reply was heard after clearing everything", () => {
    const { context, buffer, enqueue } = createPlayer();
    enqueue("ctx", 100);
    context.currentTime = 0.15;
    expect(buffer.playedOutMs("ctx")).toBeCloseTo(50, 5);

    buffer.clear();
    context.currentTime = 5;
    expect(buffer.playedOutMs("ctx")).toBe(0);
    expect(buffer.isPlayoutComplete("ctx")).toBe(false);

    enqueue("ctx", 100);
    context.currentTime = 5.12;
    expect(buffer.playedOutMs("ctx")).toBeCloseTo(20, 5);
  });

  it("handles PCM16 to Float32 conversion correctly", () => {
    const { buffer, converted } = createPlayer();
    buffer.enqueue(new Int16Array([0, 16383, -16384, 32767, -32768]).buffer);
    expect(converted).toHaveLength(1);
    expect(converted[0]![0]).toBe(0);
    [0, 0.5, -0.5, 1, -1].forEach((expected, i) => expect(converted[0]![i]).toBeCloseTo(expected, 3));
  });

  it("handles empty or invalid audio data gracefully", () => {
    const { buffer } = createPlayer();
    expect(() => buffer.enqueue(new ArrayBuffer(0), "test-context")).not.toThrow();
    expect(buffer.activeContextIds).toEqual([]);
  });
});
