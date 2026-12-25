import { describe, expect, it } from "vitest";

import { encodeWav, TurnAudioRecorder } from "./turn-recorder.js";

function decodeWav(bytes: Uint8Array): { sampleRateHz: number; channels: number; bits: number; samples: Int16Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(offset, offset + length));
  expect(tag(0, 4)).toBe("RIFF");
  expect(tag(8, 4)).toBe("WAVE");
  expect(tag(12, 4)).toBe("fmt ");
  expect(tag(36, 4)).toBe("data");
  expect(view.getUint32(4, true)).toBe(bytes.byteLength - 8);
  const dataBytes = view.getUint32(40, true);
  expect(44 + dataBytes).toBe(bytes.byteLength);
  const samples = new Int16Array(dataBytes / 2);
  for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(44 + i * 2, true);
  return {
    sampleRateHz: view.getUint32(24, true),
    channels: view.getUint16(22, true),
    bits: view.getUint16(34, true),
    samples,
  };
}

const frame = (value: number, length = 320): Int16Array => new Int16Array(length).fill(value);

function createRecorder(options?: ConstructorParameters<typeof TurnAudioRecorder>[0], inputSampleRateHz = 16000) {
  const rec = new TurnAudioRecorder(options);
  rec.onMessage({ type: "ready", audio: { inputSampleRateHz } });
  return rec;
}

function runTurn(rec: TurnAudioRecorder, turnId: string, value: number, frames = 5): void {
  rec.onMessage({ type: "speech_started", turnId });
  for (let i = 0; i < frames; i += 1) rec.pushFrame(frame(value));
  rec.onMessage({ type: "turn_complete", turnId, transcript: "x" });
}

describe("encodeWav", () => {
  it("writes a header a decoder accepts, little-endian regardless of host", () => {
    const decoded = decodeWav(encodeWav(Int16Array.from([0, 1, -1, 32767, -32768]), 16000));
    expect(decoded).toMatchObject({ sampleRateHz: 16000, channels: 1, bits: 16 });
    expect([...decoded.samples]).toEqual([0, 1, -1, 32767, -32768]);
  });

  it("refuses an invalid sample rate rather than writing an undecodable file", () => {
    expect(() => encodeWav(new Int16Array(4), 0)).toThrow(/invalid sampleRateHz/);
  });
});

describe("TurnAudioRecorder", () => {
  it("yields one decodable WAV per turn at the negotiated rate", () => {
    const rec = createRecorder({}, 24000);
    const turns = [["t1", 100], ["t2", 200], ["t3", 300]] as const;
    for (const [turnId, value] of turns) runTurn(rec, turnId, value);
    expect(rec.list().map((t) => t.turnId)).toEqual(["t1", "t2", "t3"]);
    for (const [turnId, value] of turns) {
      const decoded = decodeWav(rec.getWav(turnId)!);
      expect(decoded.sampleRateHz).toBe(24000);
      expect(decoded.samples).toEqual(frame(value, 5 * 320));
    }
  });

  it("keeps the pre-roll so the speech onset is not clipped", () => {
    const rec = createRecorder({ preRollMs: 20 });
    rec.pushFrame(frame(7));
    runTurn(rec, "t1", 9, 1);
    expect([...decodeWav(rec.getWav("t1")!).samples]).toEqual([...frame(7), ...frame(9)]);
  });

  it("attributes a turn whose id only arrives on the closing message", () => {
    const rec = createRecorder();
    rec.onMessage({ type: "speech_started" });
    rec.pushFrame(frame(5));
    rec.onMessage({ type: "speech_ended" });
    rec.onMessage({ type: "stt_output", turnId: "late", transcript: "hi" });
    expect(rec.getWav("late")).toBeDefined();
  });

  it("evicts oldest audio past maxTurns and does not grow unbounded", () => {
    const rec = createRecorder({ maxTurns: 3 });
    for (let i = 0; i < 25; i += 1) runTurn(rec, `t${String(i)}`, i + 1);
    expect(rec.list().map((t) => t.turnId)).toEqual(["t22", "t23", "t24"]);
    expect(rec.getWav("t0")).toBeUndefined();
    expect(rec.retainedBytes()).toBe(3 * 5 * 320 * 2);
  });

  it("caps a single runaway turn and says the tail was dropped", () => {
    const rec = createRecorder({ maxTurnMs: 100 });
    runTurn(rec, "stuck", 1, 100);
    const entry = rec.list()[0];
    expect(entry?.truncated).toBe(true);
    expect(entry?.byteLength).toBeLessThanOrEqual(1600 * 2 + 320 * 2);
  });

  it("reports duration from the sample count, not from wall clock", () => {
    const rec = createRecorder();
    runTurn(rec, "t1", 1, 50);
    expect(rec.list()[0]?.durationMs).toBe(1000);
  });

  it("reset drops every retained blob", () => {
    const rec = createRecorder();
    runTurn(rec, "t1", 1);
    rec.reset();
    expect(rec.list()).toHaveLength(0);
    expect(rec.retainedBytes()).toBe(0);
  });
});
