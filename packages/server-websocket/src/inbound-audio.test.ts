import { describe, expect, it } from "vitest";
import { TurnEpochMap, encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { decodeInboundBinaryAudio, resampleAudioBytes, type OpusIngressDecoder } from "./inbound-audio.js";

describe("decodeInboundBinaryAudio opus rate", () => {
  const ENGINE_RATE = 16000;
  const WIRE_RATE = 48000;

  const opusNativePcm = new Uint8Array(1920);
  const fakeOpusDecoder: OpusIngressDecoder = () => opusNativePcm;

  function opusEnvelope(): Uint8Array {
    const opusPayload = new Uint8Array([1, 2, 3, 4]);
    return encodeSyrinxAudioEnvelope(
      { sampleRateHz: WIRE_RATE, sequence: 1, encoding: "opus", durationMs: 20 },
      opusPayload,
    );
  }

  it("reports the engine rate, not the header rate, so the caller does not resample again", () => {
    const decoded = decodeInboundBinaryAudio(
      opusEnvelope(),
      ENGINE_RATE,
      false,
      new TurnEpochMap(),
      ENGINE_RATE,
      new Map(),
      fakeOpusDecoder,
    );

    expect(decoded.sampleRateHz).toBe(ENGINE_RATE);
    expect(decoded.audio.byteLength).toBe(640);

    const final = resampleAudioBytes(decoded.audio, decoded.sampleRateHz, ENGINE_RATE, new Map());
    expect(final.byteLength).toBe(640);
  });
});

describe("decodeInboundBinaryAudio encodings", () => {
  it("refuses telephony encodings instead of treating them as PCM16", () => {
    for (const encoding of ["mulaw", "alaw", "g722"] as const) {
      const frame = encodeSyrinxAudioEnvelope({ sampleRateHz: 8000, encoding }, new Uint8Array(160));
      expect(() => decodeInboundBinaryAudio(frame, 16000, false, new TurnEpochMap(), 16000, new Map(), null)).toThrow(
        `must be pcm_s16le or opus, got ${encoding}`,
      );
    }
  });
});
