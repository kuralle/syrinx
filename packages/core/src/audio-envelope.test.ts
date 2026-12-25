import { describe, expect, it } from "vitest";
import {
  SYRINX_AUDIO_ENVELOPE_HEADER_BYTES,
  TurnEpochMap,
  assertAudioFormat,
  assertAudioPayload,
  createSyrinxAudioEnvelopeView,
  decodeSyrinxAudioEnvelope,
  decodeSyrinxAudioEnvelopeInto,
  encodeSyrinxAudioEnvelope,
  encodeSyrinxAudioEnvelopeInto,
  hasSyrinxAudioEnvelope,
  stampSyrinxAudioHeader,
} from "./audio-envelope.js";
import type { AudioEncoding } from "./media-plane.js";

const ENCODINGS: AudioEncoding[] = ["pcm_s16le", "opus", "mulaw", "alaw", "g722"];

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function corrupt(change: (bytes: Uint8Array) => void): Uint8Array {
  const bytes = encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000 }, new Uint8Array(640));
  change(bytes);
  return bytes;
}

describe("syrinx.audio.v2 framing", () => {
  it("lays the header out as the documented 16 little-endian bytes", () => {
    const encoded = encodeSyrinxAudioEnvelope(
      { sampleRateHz: 24_000, encoding: "opus", audioMode: "music", sequence: 0x01020304, turnEpoch: 0x0a0b0c0d, durationMs: 20 },
      new Uint8Array([9, 8, 7]),
    );

    expect([...encoded]).toEqual([
      0x53, 0x58, 0x41, 0x32, 0b1_0010, 2, 20, 0, 0x04, 0x03, 0x02, 0x01, 0x0d, 0x0c, 0x0b, 0x0a, 9, 8, 7,
    ]);
  });

  it("carries a custom sample rate in hundreds of hertz", () => {
    const encoded = encodeSyrinxAudioEnvelope({ sampleRateHz: 44_100 }, new Uint8Array(882));

    expect([...encoded.subarray(5, 8)]).toEqual([255, 441 & 0xff, 441 >> 8]);
    expect(decodeSyrinxAudioEnvelope(encoded).header).toMatchObject({ sampleRateHz: 44_100, durationMs: 10 });
  });

  it.each(ENCODINGS)("round-trips %s at standard and custom rates", (encoding) => {
    const audio = new Uint8Array([1, 2, 3, 4]);
    for (const sampleRateHz of [8_000, 11_025, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000, 96_000]) {
      const decoded = decodeSyrinxAudioEnvelope(
        encodeSyrinxAudioEnvelope({ sampleRateHz, encoding, sequence: 0xffff_ffff, turnEpoch: 7 }, audio),
      );
      expect(decoded.header).toMatchObject({ sampleRateHz, encoding, sequence: 0xffff_ffff, turnEpoch: 7, channels: 1 });
      expect(decoded.audio).toEqual(audio);
    }
  });

  it("encodes omitted sequence and turnEpoch as 0 and derives PCM duration", () => {
    const { header } = decodeSyrinxAudioEnvelope(
      encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000 }, new Uint8Array(640)),
    );

    expect(header).toEqual({
      sampleRateHz: 16_000,
      encoding: "pcm_s16le",
      channels: 1,
      audioMode: "speech",
      sequence: 0,
      turnEpoch: 0,
      durationMs: 20,
    });
  });

  it("starts the payload on a 16-byte boundary so PCM can be read in place", () => {
    const samples = new Int16Array([1, -2, 32_767, -32_768]);
    const encoded = encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000 }, new Uint8Array(samples.buffer));
    const { audio } = decodeSyrinxAudioEnvelope(encoded);

    expect(audio.byteOffset % 16).toBe(0);
    expect(audio.buffer).toBe(encoded.buffer);
    expect(new Int16Array(audio.buffer, audio.byteOffset, audio.byteLength / 2)).toEqual(samples);
  });

  it("stamps a header into reserved headroom without moving the payload", () => {
    const buffer = new Uint8Array(SYRINX_AUDIO_ENVELOPE_HEADER_BYTES + 8);
    buffer.set([1, 2, 3, 4], SYRINX_AUDIO_ENVELOPE_HEADER_BYTES);

    const framed = stampSyrinxAudioHeader(buffer, 4, { sampleRateHz: 16_000, sequence: 5 });

    expect(framed.buffer).toBe(buffer.buffer);
    expect(framed).toEqual(encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000, sequence: 5 }, new Uint8Array([1, 2, 3, 4])));
    expect(() => stampSyrinxAudioHeader(buffer, 10, { sampleRateHz: 16_000 })).toThrow(/needs 26 bytes/);
  });

  it("encodes into and decodes from caller-owned buffers, including at an offset", () => {
    const out = new Uint8Array(new ArrayBuffer(100), 3, 40);
    const dst = createSyrinxAudioEnvelopeView();

    const framed = encodeSyrinxAudioEnvelopeInto(out, viewOf(out), { sampleRateHz: 8_000, encoding: "mulaw" }, new Uint8Array([5, 6]));
    const decoded = decodeSyrinxAudioEnvelopeInto(framed, viewOf(framed), dst);

    expect(framed.byteLength).toBe(18);
    expect(decoded).toBe(dst);
    expect(dst).toMatchObject({ sampleRateHz: 8_000, encoding: "mulaw", audio: new Uint8Array([5, 6]) });
    expect(() =>
      encodeSyrinxAudioEnvelopeInto(new Uint8Array(17), new DataView(new ArrayBuffer(17)), { sampleRateHz: 8_000 }, new Uint8Array(2)),
    ).toThrow(/needs 18 bytes/);
  });

  it.each<[string, (bytes: Uint8Array) => void, RegExp]>([
    ["wrong magic", (b) => { b[3] = 0x31; }, /magic is missing/],
    ["reserved flags", (b) => { b[4] = 0b0010_0000; }, /reserved flags/],
    ["stereo", (b) => { b[4] = 1; }, /mono/],
    ["an unknown encoding", (b) => { b[4] = 5 << 1; }, /encoding code: 5/],
    ["an unknown rate code", (b) => { b[5] = 4; }, /sampleRateHz code: 4/],
    ["a zero custom rate", (b) => { b.set([255, 0, 0], 5); }, /sampleRateHz must be a positive/],
    ["a duration that contradicts the payload", (b) => { b[6] = 200; }, /durationMs does not match/],
  ])("rejects a frame with %s", (_name, change, message) => {
    expect(() => decodeSyrinxAudioEnvelope(corrupt(change))).toThrow(message);
  });

  it("rejects truncated frames, partial samples and empty compressed payloads", () => {
    const encoded = encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000 }, new Uint8Array(4));
    const opusHeaderOnly = encodeSyrinxAudioEnvelope({ sampleRateHz: 48_000, encoding: "opus" }, new Uint8Array(1)).subarray(0, 16);

    expect(() => decodeSyrinxAudioEnvelope(encoded.subarray(0, 3))).toThrow(/magic is missing/);
    expect(() => decodeSyrinxAudioEnvelope(encoded.subarray(0, 15))).toThrow(/truncated/);
    expect(() => decodeSyrinxAudioEnvelope(encoded.subarray(0, 19))).toThrow(/even number of bytes/);
    expect(() => decodeSyrinxAudioEnvelope(opusHeaderOnly)).toThrow(/must not be empty/);
  });

  it("refuses to encode a header the wire cannot represent", () => {
    const pcm = new Uint8Array(4);
    expect(() => encodeSyrinxAudioEnvelope({ sampleRateHz: 0 }, pcm)).toThrow(/sampleRateHz/);
    expect(() => encodeSyrinxAudioEnvelope({ sampleRateHz: 16_050 }, pcm)).toThrow(/exactly/);
    expect(() => encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000, sequence: -1 }, pcm)).toThrow(/sequence/);
    expect(() => encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000, turnEpoch: 2 ** 32 }, pcm)).toThrow(/turnEpoch/);
    expect(() => encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000, durationMs: 1.5 }, pcm)).toThrow(/durationMs/);
    expect(() => encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000 }, new Uint8Array(3))).toThrow(/even number/);
  });

  it("tells framed audio from raw audio", () => {
    expect(hasSyrinxAudioEnvelope(encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000 }, new Uint8Array(2)))).toBe(true);
    expect(hasSyrinxAudioEnvelope(new Uint8Array([0x53, 0x58]))).toBe(false);
    expect(hasSyrinxAudioEnvelope(new Uint8Array(32))).toBe(false);
  });
});

describe("audio format checks", () => {
  it("accepts every encoding and rejects unknown encodings, stereo and invalid rates", () => {
    for (const encoding of ENCODINGS) {
      expect(() => assertAudioFormat({ encoding, sampleRateHz: 8_000, channels: 1 })).not.toThrow();
    }
    expect(() => assertAudioFormat({ encoding: "mp3" as AudioEncoding, sampleRateHz: 8_000, channels: 1 })).toThrow(/mp3/);
    expect(() => assertAudioFormat({ encoding: "pcm_s16le", sampleRateHz: 16_000, channels: 2 as 1 })).toThrow(/mono/);
    expect(() => assertAudioFormat({ encoding: "pcm_s16le", sampleRateHz: 1.5, channels: 1 })).toThrow(/sampleRateHz/);
  });

  it("requires whole PCM samples and a non-empty compressed payload", () => {
    expect(() => assertAudioPayload({ encoding: "pcm_s16le" }, new Uint8Array(3))).toThrow(/even number of bytes/);
    expect(() => assertAudioPayload({ encoding: "pcm_s16le" }, new Uint8Array())).not.toThrow();
    for (const encoding of ENCODINGS.slice(1)) {
      expect(() => assertAudioPayload({ encoding }, new Uint8Array())).toThrow(/must not be empty/);
      expect(() => assertAudioPayload({ encoding }, new Uint8Array(3))).not.toThrow();
    }
  });
});

describe("TurnEpochMap", () => {
  it("gives a context one stable epoch and finds the context again", () => {
    const epochs = new TurnEpochMap();
    const first = epochs.epochFor("turn-a");
    const second = epochs.epochFor("turn-b");

    expect(first).toBeGreaterThan(0);
    expect(second).not.toBe(first);
    expect(epochs.epochFor("turn-a")).toBe(first);
    expect(epochs.contextIdFor(first)).toBe("turn-a");
    expect(epochs.contextIdFor(second)).toBe("turn-b");
    expect(epochs.contextIdFor(0)).toBeUndefined();
    expect(epochs.contextIdFor(999)).toBeUndefined();
  });

  it("never lets the two ends of a connection allocate the same epoch", () => {
    const server = new TurnEpochMap("server");
    const client = new TurnEpochMap("client");
    const ids = Array.from({ length: 20 }, (_, i) => `turn-${String(i)}`);
    const all = [...ids.map((id) => server.epochFor(id)), ...ids.map((id) => client.epochFor(id))];

    expect(new Set(all).size).toBe(40);
  });

  it("replies with the epoch the peer announced", () => {
    const epochs = new TurnEpochMap("server");
    epochs.register(8, "turn-a");

    expect(epochs.epochFor("turn-a")).toBe(8);
    expect(epochs.has("turn-a")).toBe(true);
    expect(epochs.has("turn-b")).toBe(false);
  });

  it("maps the empty context to epoch 0, which means the current turn", () => {
    const epochs = new TurnEpochMap();
    epochs.epochFor("turn-a");

    expect(epochs.epochFor("")).toBe(0);
    expect(epochs.has("")).toBe(true);
  });

  it("evicts the least recently used turn once full", () => {
    const epochs = new TurnEpochMap("server", 2);
    const a = epochs.epochFor("a");
    const b = epochs.epochFor("b");
    epochs.contextIdFor(a);
    const c = epochs.epochFor("c");

    expect(epochs.contextIdFor(b)).toBeUndefined();
    expect(epochs.has("b")).toBe(false);
    expect(epochs.contextIdFor(a)).toBe("a");
    expect(epochs.contextIdFor(c)).toBe("c");
  });

  it("forgets everything on clear and rejects unusable registrations", () => {
    const epochs = new TurnEpochMap();
    const epoch = epochs.epochFor("a");
    epochs.clear();

    expect(epochs.contextIdFor(epoch)).toBeUndefined();
    expect(epochs.has("a")).toBe(false);
    expect(() => epochs.register(0, "a")).toThrow(/turnEpoch/);
    expect(() => epochs.register(2 ** 32, "a")).toThrow(/turnEpoch/);
    expect(() => epochs.register(3, "")).toThrow(/context id/);
  });
});
