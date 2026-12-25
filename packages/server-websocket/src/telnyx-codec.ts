import type { AudioFormat, VoiceAgentSession } from "@kuralle-syrinx/core";
import {
  bigEndianPcm16BytesToSamples,
  createG722DecoderState,
  createG722EncoderState,
  decodeALawToPcm16,
  decodeG722,
  decodeMuLawToPcm16,
  encodeG722,
  encodePcm16ToALaw,
  encodePcm16ToMuLaw,
  pcm16SamplesToBigEndianBytes,
  type G722DecoderState,
  type G722EncoderState,
} from "@kuralle-syrinx/core/audio";

export type TelnyxCodec = "PCMU" | "L16" | "PCMA" | "G722";

export interface TelnyxStartMediaFormat {
  readonly encoding?: string;
  readonly sample_rate?: number | string;
  readonly channels?: number | string;
}

export interface TelnyxStartPayload {
  readonly stream_id?: string;
  readonly call_control_id?: string;
  readonly call_session_id?: string;
  readonly media_format?: TelnyxStartMediaFormat;
}

export interface TelnyxG722State {
  decoder: G722DecoderState | null;
  encoder: G722EncoderState | null;
}

export function wireSampleRateForCodec(codec: TelnyxCodec): number {
  return codec === "L16" || codec === "G722" ? 16_000 : 8_000;
}

export const outboundSampleRateForCodec = wireSampleRateForCodec;

const WIRE_ENCODINGS = { PCMU: "mulaw", PCMA: "alaw", G722: "g722", L16: "pcm_s16le" } as const;

function wireFormat(codec: TelnyxCodec): AudioFormat {
  return { encoding: WIRE_ENCODINGS[codec], sampleRateHz: wireSampleRateForCodec(codec), channels: 1 };
}

export function negotiateTelnyxInboundPassthrough(
  session: VoiceAgentSession,
  inboundCodec: TelnyxCodec,
  outboundCodec: TelnyxCodec,
  mixesOutbound: boolean,
): boolean {
  const plan = session.negotiateMediaRoute({
    input: wireFormat(inboundCodec),
    output: wireFormat(outboundCodec),
    mixesOutbound,
  });
  return plan.inboundPassthrough && inboundCodec !== "L16";
}

export function telnyxWireEncoding(codec: TelnyxCodec): AudioFormat["encoding"] {
  return WIRE_ENCODINGS[codec];
}

export function createTelnyxG722State(codec: TelnyxCodec): TelnyxG722State {
  if (codec !== "G722") return { decoder: null, encoder: null };
  return {
    decoder: createG722DecoderState(),
    encoder: createG722EncoderState(),
  };
}

export function validateTelnyxStart(
  start: TelnyxStartPayload,
): { readonly codec: TelnyxCodec; readonly sampleRateHz: number } {
  const format = start.media_format;
  if (!format) throw new Error("Telnyx start event is missing media_format");
  const encoding = format.encoding?.trim().toUpperCase();
  if (encoding !== "PCMU" && encoding !== "L16" && encoding !== "PCMA" && encoding !== "G722") {
    throw new Error(`Unsupported Telnyx media encoding: ${format.encoding ?? "unknown"}`);
  }
  const sampleRateHz = numberFromString(format.sample_rate);
  if (sampleRateHz === null) throw new Error(`Unsupported Telnyx sample rate: ${String(format.sample_rate)}`);
  if ((encoding === "PCMU" || encoding === "PCMA") && sampleRateHz !== 8000) {
    throw new Error(`Unsupported Telnyx ${encoding} sample rate: ${String(format.sample_rate)}`);
  }
  if ((encoding === "L16" || encoding === "G722") && sampleRateHz !== 16000) {
    throw new Error(`Unsupported Telnyx ${encoding} sample rate: ${String(format.sample_rate)}`);
  }
  const channels = numberFromString(format.channels);
  if (channels !== 1) throw new Error(`Unsupported Telnyx channel count: ${String(format.channels)}`);
  return { codec: encoding as TelnyxCodec, sampleRateHz };
}

export function decodeTelnyxInboundPayload(
  input: Uint8Array,
  codec: TelnyxCodec,
  g722: TelnyxG722State,
): Int16Array {
  switch (codec) {
    case "PCMU":
      return decodeMuLawToPcm16(input);
    case "PCMA":
      return decodeALawToPcm16(input);
    case "G722": {
      if (!g722.decoder) g722.decoder = createG722DecoderState();
      return decodeG722(g722.decoder, input);
    }
    case "L16":
      return bigEndianPcm16BytesToSamples(input);
  }
}

export function encodeTelnyxOutboundPayload(
  samples: Int16Array,
  codec: TelnyxCodec,
  g722: TelnyxG722State,
): Uint8Array {
  switch (codec) {
    case "PCMU":
      return encodePcm16ToMuLaw(samples);
    case "PCMA":
      return encodePcm16ToALaw(samples);
    case "G722": {
      if (!g722.encoder) g722.encoder = createG722EncoderState();
      return encodeG722(g722.encoder, samples);
    }
    case "L16":
      return pcm16SamplesToBigEndianBytes(samples);
  }
}

export function splitTelnyxEncodedFrames(
  encoded: Uint8Array,
  codec: TelnyxCodec,
  wireSampleRateHz: number,
  frameDurationMs: number,
): Uint8Array[] {
  const samplesPerFrame = Math.max(1, Math.round((wireSampleRateHz * frameDurationMs) / 1000));
  const frameBytes =
    codec === "G722"
      ? Math.max(1, samplesPerFrame >> 1)
      : samplesPerFrame * (codec === "L16" ? 2 : 1);
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < encoded.byteLength; offset += frameBytes) {
    frames.push(encoded.subarray(offset, Math.min(encoded.byteLength, offset + frameBytes)));
  }
  return frames;
}

export function defaultTelnyxContextId(start: TelnyxStartPayload): string {
  const callControlId = start.call_control_id?.trim();
  if (callControlId) return `telnyx-${callControlId}`;
  const callSessionId = start.call_session_id?.trim();
  if (callSessionId) return `telnyx-${callSessionId}`;
  const streamId = start.stream_id?.trim();
  if (streamId) return `telnyx-${streamId}`;
  return `telnyx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function numberFromString(value: number | string | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}
