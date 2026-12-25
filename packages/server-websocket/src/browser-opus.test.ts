import { describe, expect, it } from "vitest";
import { BROWSER_OPUS_FRAME_DURATION_MS, createBrowserOpusCodec } from "./browser-opus.js";

const FRAME_SAMPLES = (48_000 * BROWSER_OPUS_FRAME_DURATION_MS) / 1000;

describe("browser opus codec", () => {
  it("round-trips a full frame", () => {
    const pcm = Int16Array.from({ length: FRAME_SAMPLES }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48_000)));
    const codec = createBrowserOpusCodec();
    const [wire] = codec.encodePcm16Frame(pcm);
    expect(wire!.byteLength).toBeGreaterThan(0);
    expect(codec.decodeOpusFrame(wire!)).toHaveLength(FRAME_SAMPLES);
    codec.close();
  });

  it("holds partial PCM until a frame fills or a flush pads it", () => {
    const codec = createBrowserOpusCodec();
    const half = new Int16Array(FRAME_SAMPLES / 2);
    expect(codec.encodePcm16Frame(half, false)).toEqual([]);
    expect(codec.encodePcm16Frame(half, false)).toHaveLength(1);
    expect(codec.encodePcm16Frame(half, false)).toEqual([]);
    expect(codec.encodePcm16Frame(new Int16Array(0), true)).toHaveLength(1);
    codec.close();
  });
});
