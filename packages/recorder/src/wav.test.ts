import { describe, expect, it } from "vitest";
import { interleaveStereoPcm16, pcm16ToWav } from "./wav.js";

describe("pcm16ToWav", () => {
  it("writes a canonical 44-byte RIFF/PCM header for the given rate and channels", () => {
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const wav = pcm16ToWav(pcm, 16000, 1);
    expect(wav.byteLength).toBe(44 + 4);
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + 4);
    expect(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!)).toBe("WAVE");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint32(40, true)).toBe(4);
    expect([...wav.subarray(44)]).toEqual([1, 2, 3, 4]);
  });

  it("sets stereo blockAlign and byteRate", () => {
    const view = new DataView(pcm16ToWav(new Uint8Array(8), 24000, 2).buffer);
    expect(view.getUint16(32, true)).toBe(4);
    expect(view.getUint32(28, true)).toBe(24000 * 4);
  });
});

describe("interleaveStereoPcm16", () => {
  it("interleaves L/R frames and pads the shorter stream with silence", () => {
    const left = new Uint8Array([0x10, 0x00, 0x20, 0x00]);
    const right = new Uint8Array([0x01, 0x00]);
    const out = interleaveStereoPcm16(left, right);
    const view = new DataView(out.buffer);
    expect(out.byteLength).toBe(2 * 4);
    expect(view.getInt16(0, true)).toBe(16);
    expect(view.getInt16(2, true)).toBe(1);
    expect(view.getInt16(4, true)).toBe(32);
    expect(view.getInt16(6, true)).toBe(0);
  });
});
