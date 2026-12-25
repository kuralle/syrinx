import { describe, expect, it } from "vitest";
import { MediaPlane, type AudioFrameView, type AudioProcessor } from "./media-plane.js";

const PCM = new Uint8Array([1, 0]);

function appendByte(name: string, value: number): AudioProcessor {
  return {
    name,
    process(frame) {
      frame.bytes = new Uint8Array([...frame.bytes, value]);
      return frame;
    },
  };
}

describe("MediaPlane", () => {
  it("delivers the frame to every sink before push returns", () => {
    const plane = new MediaPlane();
    const seen: AudioFrameView[] = [];
    plane.onInbound((frame) => seen.push({ ...frame }));

    const seq = plane.pushInbound(PCM, 16_000, "turn-1", 1234, "pcm_s16le", 7);

    expect(seq).toBe(1);
    expect(seen).toEqual([
      { bytes: PCM, sampleRateHz: 16_000, encoding: "pcm_s16le", channels: 1, seq: 1, turnEpoch: 7, contextId: "turn-1", timestampMs: 1234 },
    ]);
    expect(seen[0]!.bytes).toBe(PCM);
  });

  it("runs processors in the order they were added until they are disposed", () => {
    const plane = new MediaPlane();
    const seen: number[][] = [];
    const removeFirst = plane.addOutboundProcessor(appendByte("first", 2));
    plane.addOutboundProcessor(appendByte("second", 3));
    plane.onOutbound((frame) => seen.push([...frame.bytes]));

    plane.pushOutbound(PCM, 24_000, "turn-1");
    removeFirst();
    plane.pushOutbound(PCM, 24_000, "turn-1");

    expect(seen).toEqual([[1, 0, 2, 3], [1, 0, 3]]);
  });

  it("delivers a replacement frame with the plane's own sequence number", () => {
    const plane = new MediaPlane();
    const seqs: number[] = [];
    plane.addInboundProcessor({ name: "replace", process: (frame) => ({ ...frame, seq: 99 }) });
    plane.onInbound((frame) => seqs.push(frame.seq));

    plane.pushInbound(PCM, 16_000, "turn-1");
    plane.pushInbound(PCM, 16_000, "turn-1");

    expect(seqs).toEqual([1, 2]);
  });

  it("gives a suppressed frame no sequence number and no delivery", () => {
    const plane = new MediaPlane();
    const later: string[] = [];
    const seqs: number[] = [];
    plane.addInboundProcessor({ name: "gate", process: (frame) => (frame.contextId === "muted" ? null : frame) });
    plane.addInboundProcessor({
      name: "after",
      process(frame) {
        later.push(frame.contextId);
        return frame;
      },
    });
    plane.onInbound((frame) => seqs.push(frame.seq));

    expect(plane.pushInbound(PCM, 16_000, "live")).toBe(1);
    expect(plane.pushInbound(PCM, 16_000, "muted")).toBe(1);
    expect(plane.pushInbound(PCM, 16_000, "live")).toBe(2);

    expect(seqs).toEqual([1, 2]);
    expect(later).toEqual(["live", "live"]);
  });

  it("numbers each direction separately", () => {
    const plane = new MediaPlane();
    plane.pushInbound(PCM, 16_000, "turn-1");
    plane.pushInbound(PCM, 16_000, "turn-1");
    plane.pushOutbound(PCM, 24_000, "turn-1");

    expect([plane.lastInboundSeq, plane.lastOutboundSeq]).toEqual([2, 1]);
  });

  it("keeps the outer frame intact when a sink pushes another frame", () => {
    const plane = new MediaPlane();
    const seen: Array<[string, number]> = [];
    plane.onInbound((frame) => {
      if (frame.contextId === "outer") plane.pushInbound(PCM, 16_000, "inner");
    });
    plane.onInbound((frame) => seen.push([frame.contextId, frame.seq]));

    plane.pushInbound(PCM, 16_000, "outer");

    expect(seen).toEqual([["inner", 2], ["outer", 1]]);
  });

  it("names the processor when audio is not in the format it requires", () => {
    const plane = new MediaPlane();
    plane.addInboundProcessor({
      name: "denoise",
      requiredFormat: { encoding: "pcm_s16le", sampleRateHz: 48_000, channels: 1 },
      process: (frame) => frame,
    });

    expect(() => plane.pushInbound(PCM, 16_000, "turn-1")).toThrow(/"denoise" requires pcm_s16le@48000, got pcm_s16le@16000/);
    expect(plane.pushInbound(PCM, 48_000, "turn-1")).toBe(1);
  });

  it("closes every processor even when one fails, reports the failure, and then delivers nothing", () => {
    const plane = new MediaPlane();
    const closed: string[] = [];
    let delivered = 0;
    plane.addInboundProcessor({
      name: "bad",
      process: (frame) => frame,
      close() {
        throw new Error("close failed");
      },
    });
    plane.addOutboundProcessor({ name: "good", process: (frame) => frame, close: () => closed.push("good") });
    plane.onInbound(() => {
      delivered += 1;
    });

    expect(() => plane.close()).toThrow(AggregateError);
    plane.pushInbound(PCM, 16_000, "turn-1");

    expect(closed).toEqual(["good"]);
    expect(delivered).toBe(0);
  });
});
